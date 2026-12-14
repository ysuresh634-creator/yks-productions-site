/* YKS Talents — the application (one screen, mobile-first).

   Fail-proof rules (Nov 2026): nothing outside the form can stop a real applicant.
   Follow tap, follow check, AI bio and the PDF build are all optional: on failure or
   timeout they only add a review flag. Photos are converted/compressed on the phone
   (HEIC → JPEG, shrunk until the set fits), the post is retried, and if it still can't
   go through she gets a WhatsApp fallback. Everything typed (and the photos, where the
   browser allows) is kept on the device until a successful send.

   Order is strict and every step lives in ONE handler chain:
     1. Follow @yks_photoworks (tap): a nudge only, submit is never locked behind it
     2. Submit → every field validated → board gate (the select's own value)
        → photos + PDF → Apps Script (Drive + owner email) → engine
     3. Only then: "Last step: send me a WhatsApp" — the number is assembled
        here, inside the success handler, never earlier
     4. The applicant never gets the portfolio PDF (no link, no download):
        it goes only to the owner, who shares it with the talent he picks.
   The portfolio PDF is built inside the submit chain only AFTER the likely-male
   verdict (name list or photo AI, capped at ~7.5 s). A likely man: the book is
   never rendered or uploaded (pdfSkipped=likely male); photos still go to Drive
   and the email is flagged. Otherwise the PDF is sent with the photos in ONE
   post to the YKS Apps Script web app, which saves everything to Google Drive,
   emails the owner and answers with the Drive link of the PDF (kept off the
   applicant's screen and WhatsApp). A failed PDF build never blocks the application.
   An application the board can't take stops at step 2 with one neutral
   line: nothing uploads, nothing is sent, no link, no number. */
(function () {
  'use strict';
  // YKS Talents intake (Google Apps Script web app on the owner's Google account).
  // It re-checks every rule server-side, saves to Drive and emails the owner.
  var APPS_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbz_36FeQLa2AsN-GzlYZWhT-VgqQ9UabIogrysT_5eHl-tZWbpNAkZhg26S3E2l3QRp/exec';
  var SEND_TIMEOUT = 150000;   // per try: up to 12 photos + the PDF can take a couple of minutes on a slow phone
  var RETRY_WAITS = [4000, 10000];   // two more tries after a dropped / failed post (the script de-duplicates)
  var ENGINE_URL = 'https://yks-talents-engine.ysuresh634.workers.dev';
  var MAX_RAW = 12 * 1024 * 1024;   // a photo the phone can't re-encode is sent as-is up to this size
  // photo prep before sending, sharper for short sets; each step down is used only if the set is over budget.
  // Apps Script has no published cap on a web-app POST (reports put failures around ~24 MB+), so the
  // whole body is kept under ~14 MB of base64: photos ≤ ~9.5 MB, the PDF ≤ ~4 MB.
  var PREP_STEPS = [[2000, 0.85], [1800, 0.82], [1600, 0.78], [1400, 0.74], [1200, 0.7], [1024, 0.66]];
  var PHOTO_BUDGET = 9.5e6, PDF_BUDGET = 4.2e6, BODY_CAP = 16e6;   // base64 characters
  var BLOCKED = 'Sorry, this application can\u2019t be submitted right now.';
  // live follower check (workers/follow-check). Unreachable / slow / unsure → null → the
  // application still goes in, marked [REVIEW] "Follow check unavailable".
  var FOLLOW_CHECK_URL = 'https://yks-follow-check.ysuresh634.workers.dev/check', FOLLOW_TIMEOUT = 5000;
  function followCheck(handle) {
    return new Promise(function (resolve) {
      var settled = false, ctl = typeof AbortController === 'function' ? new AbortController() : null;
      var t = setTimeout(function () { if (ctl) ctl.abort(); finish(null); }, FOLLOW_TIMEOUT);
      function finish(v) { if (settled) return; settled = true; clearTimeout(t); resolve(v); }
      try {
        fetch(FOLLOW_CHECK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ handle: handle }), signal: ctl ? ctl.signal : undefined, credentials: 'omit' })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (j) { finish(j && typeof j.follows === 'boolean' ? j.follows : null); }, function () { finish(null); });
      } catch (e) { finish(null); }
    });
  }

  var $ = function (s, c) { return (c || document).querySelector(s); };
  var form = $('#talForm'); if (!form) return;
  var submitBtn = $('#taSubmit'), statusEl = $('#taStatus');
  var SUBMIT_LABEL = (submitBtn.textContent || '').trim() || 'Submit application';
  var followBtn = $('#taFollow'), followTick = $('#taFollowed'), followHint = $('#taFollowHint');
  var photos = [];          // File[] — the ordered set: close-up 1, close-up 2, full-length, mid-shot, other, extras
  var followed = false, busy = false;
  var T0 = Date.now(), MIN_MS = 8000;   // a real person can't fill this in under ~8 s; scripts and replays can

  function say(t) { statusEl.textContent = t || ''; statusEl.hidden = !t; }
  function sync() { submitBtn.disabled = busy; }   // only an in-flight send disables submit; submit explains anything missing

  /* ── 1 · follow: a gentle nudge, never a lock ── */
  function markFollowed() {
    followed = true; followTick.checked = true;
    followBtn.classList.add('done'); followBtn.querySelector('span').textContent = 'Following @yks_photoworks \u2713';
    if (followHint) followHint.hidden = true;
  }
  followBtn.addEventListener('click', function () { markFollowed(); try { localStorage.setItem('yks_apply_followed', '1'); } catch (e) {} });
  try { if (localStorage.getItem('yks_apply_followed') === '1') markFollowed(); } catch (e) {}
  sync();

  /* ── photos: 5 labelled slots (2 face close-ups first) + up to 3 extras ──
     Each photo is checked as it's added: an image, at least MIN_SIDE px on the short side
     (when the browser can read it — HEIC often can't, so it's let through and flagged), and
     not the same picture as another slot (name+size, SHA-256 of the bytes, and a tiny
     difference-hash so a re-saved or re-sent copy of the same shot is caught too). */
  var SLOTS = [
    { k: 'close1', label: 'Close-up 1', sub: 'face clearly visible', cap: 'Close-up 1' },
    { k: 'close2', label: 'Close-up 2', sub: 'face clearly visible', cap: 'Close-up 2' },
    { k: 'full', label: 'Full-length', sub: 'head to toe', cap: 'Full-length' },
    { k: 'mid', label: 'Mid-shot', sub: 'waist up', cap: 'Mid-shot' },
    { k: 'other', label: 'One more', sub: 'any other angle or look', cap: 'Other' }
  ];
  // MIN_SIDE: below this a photo is refused (it can't print). 600 lets WhatsApp-forwarded photos
  // (720×1280) through; anything under GOOD_SIDE is accepted but flagged for review.
  var MIN_PHOTOS = 5, MAX_EXTRA = 7, MIN_SIDE = 600, GOOD_SIDE = 800;   // 5 required + up to 7 extras = 12
  var slotBox = $('#taSlots'), slotState = {}, extras = [], pending = 0;
  function isImg(f) { return /^image\//.test(f.type) || /\.(jpe?g|png|webp|heic|heif|avif)$/i.test(f.name); }
  function isHeic(f) { return /image\/hei[cf]/i.test(f.type || '') || /\.(heic|heif)$/i.test(f.name || ''); }
  function loadScript(src, test) {
    return new Promise(function (res) {
      if (test()) return res(true);
      var s = document.createElement('script'); s.src = src;
      s.onload = function () { res(test()); }; s.onerror = function () { res(false); };
      document.head.appendChild(s);
    });
  }
  function asFile(blob, name, type) {
    try { return new File([blob], name, { type: type }); } catch (e) { try { blob.name = name; } catch (e2) {} return blob; }
  }
  // HEIC this browser can't show (Android Chrome, older Safari) → JPEG on the phone, so it previews,
  // gets size-checked and compresses like any other photo. null if it can't (then it goes as-is).
  function heicToJpeg(f) {
    var work = loadScript('/js/vendor/heic2any.min.js', function () { return !!window.heic2any; }).then(function (ok) {
      if (!ok) return null;
      return window.heic2any({ blob: f, toType: 'image/jpeg', quality: 0.9 }).then(function (o) {
        var b = Array.isArray(o) ? o[0] : o;
        return b && b.size ? asFile(b, String(f.name || 'photo').replace(/\.[^.]*$/, '') + '.jpg', 'image/jpeg') : null;
      }, function () { return null; });
    }, function () { return null; });
    return Promise.race([work, new Promise(function (res) { setTimeout(function () { res(null); }, 90000); })]);
  }
  function hex(buf) { return [].map.call(new Uint8Array(buf), function (x) { return ('0' + x.toString(16)).slice(-2); }).join(''); }
  function sha(f) {
    try { if (!(window.crypto && crypto.subtle && f.arrayBuffer)) return Promise.resolve(''); return f.arrayBuffer().then(function (b) { return crypto.subtle.digest('SHA-256', b); }).then(hex, function () { return ''; }); }
    catch (e) { return Promise.resolve(''); }
  }
  // pixel size + a 64-bit difference hash, read once; HEIC the browser can't decode → { w:0 }
  function look(f) {
    return new Promise(function (res) {
      var u = URL.createObjectURL(f), im = new Image();
      im.onload = function () {
        var out = { w: im.naturalWidth, h: im.naturalHeight, d: '' };
        try { var c = document.createElement('canvas'); c.width = 9; c.height = 8; var x = c.getContext('2d'); x.drawImage(im, 0, 0, 9, 8);
          var px = x.getImageData(0, 0, 9, 8).data, bits = '';
          for (var r = 0; r < 8; r++) for (var q = 0; q < 8; q++) { var i = (r * 9 + q) * 4, j = i + 4; bits += (px[i] + px[i + 1] + px[i + 2]) > (px[j] + px[j + 1] + px[j + 2]) ? '1' : '0'; }
          out.d = bits; } catch (e) {}
        URL.revokeObjectURL(u); res(out);
      };
      im.onerror = function () { URL.revokeObjectURL(u); res({ w: 0, h: 0, d: '' }); };
      im.src = u;
    });
  }
  function ham(a, b) { if (!a || !b || a.length !== b.length) return 99; var n = 0; for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) n++; return n; }
  function entries() { var out = []; SLOTS.forEach(function (s) { if (slotState[s.k]) out.push(slotState[s.k]); }); return out.concat(extras); }
  function ordered() { return entries().map(function (e) { return e.file; }); }
  function dupOf(e, skip) {
    var all = entries();
    for (var i = 0; i < all.length; i++) { var o = all[i]; if (o === skip) continue;
      if ((o.file.name === e.file.name && o.file.size === e.file.size) || (e.sha && o.sha === e.sha) || ham(e.d, o.d) <= 2) return o; }
    return null;
  }
  function check(f) {   // → Promise<{ok, e, msg}>
    if (!isImg(f)) return Promise.resolve({ ok: false, msg: 'That file isn\u2019t a photo. Add a JPG, PNG or HEIC.' });
    pending++; if (isHeic(f)) { var pc = $('#taPhotoCount'); if (pc) pc.textContent = 'Reading your HEIC photo\u2026 a few seconds.'; }
    return Promise.all([sha(f), look(f)]).then(function (r) {
      if (r[1].w || !isHeic(f)) return [f, r[0], r[1]];
      return heicToJpeg(f).then(function (j) {
        if (!j) return [f, r[0], r[1]];
        return look(j).then(function (l) { return l.w ? [j, r[0], l] : [f, r[0], r[1]]; });
      });
    }).then(function (r3) {
      pending--;
      var f0 = f; f = r3[0]; var r = [r3[1], r3[2]];
      var e = { file: f, orig: f0, sha: r[0], w: r[1].w, h: r[1].h, d: r[1].d };
      if (dims && e.w) dims.set(f, [e.w, e.h]);
      if (!e.w && f.size > MAX_RAW) return { ok: false, msg: 'This photo is too large to send (' + Math.round(f.size / 1048576) + ' MB). Pick a JPG version of it, or a smaller copy.' };
      if (e.w && Math.min(e.w, e.h) < MIN_SIDE) return { ok: false, msg: 'This photo is too small (' + e.w + '\u00d7' + e.h + '). Use the original from your camera roll, at least ' + MIN_SIDE + ' px on the short side.' };
      var d = dupOf(e);
      if (d) return { ok: false, msg: 'That\u2019s the same photo as ' + (d.cap ? '\u201c' + d.cap + '\u201d' : 'one you already added') + '. Each slot needs a different photo.' };
      return { ok: true, e: e };
    }, function () {   // never leave the counter stuck: a failed read lets the photo through as-is
      pending = Math.max(0, pending - 1); slotErr('');
      return f.size > MAX_RAW ? { ok: false, msg: 'This photo couldn\u2019t be read on this phone. Pick another photo, or a screenshot of it.' } : { ok: true, e: { file: f, orig: f, sha: '', w: 0, h: 0, d: '' } };
    });
  }
  function thumb(e, onRemove, cap, sub) {
    var d = document.createElement('div'); d.className = 'ta-thumb';
    var im = document.createElement('img'); im.alt = cap; im.src = URL.createObjectURL(e.file);
    im.onerror = function () { d.classList.add('noprev'); d.setAttribute('data-name', e.file.name); };
    var x = document.createElement('button'); x.type = 'button'; x.setAttribute('aria-label', 'Remove ' + cap); x.textContent = '\u00d7';
    x.onclick = onRemove;
    var t = document.createElement('span'); t.className = 'ta-slot-cap'; t.textContent = cap;
    d.appendChild(im); d.appendChild(x); d.appendChild(t); return d;
  }
  function picker(cap, sub, multiple, onFiles, req) {
    var l = document.createElement('label'); l.className = 'ta-add ta-slot' + (req ? ' req' : ''); l.tabIndex = 0;
    l.innerHTML = '<span><b>+</b><em></em><i></i></span>';
    l.querySelector('em').textContent = cap; l.querySelector('i').textContent = sub;
    var inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/*,.heic,.heif'; inp.hidden = true; if (multiple) inp.multiple = true;
    inp.addEventListener('change', function () { var fs = [].slice.call(inp.files || []); inp.value = ''; onFiles(fs); });
    l.appendChild(inp);
    l.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); inp.click(); } });
    return l;
  }
  function slotErr(msg) { if (msg) setErr(slotBox, msg); else clearErr(slotBox); }
  function renderSlots() {
    slotBox.innerHTML = '';
    SLOTS.forEach(function (s) {
      var w = document.createElement('div'); w.className = 'ta-slotwrap'; w.setAttribute('data-slot', s.k);
      var e = slotState[s.k];
      if (e) w.appendChild(thumb(e, function () { delete slotState[s.k]; renderSlots(); }, s.label, s.sub));
      else w.appendChild(picker(s.label, s.sub, false, function (fs) {
        if (!fs[0]) return;
        check(fs[0]).then(function (r) { if (!r.ok) { slotErr(r.msg); return; } r.e.cap = s.label; slotState[s.k] = r.e; slotErr(''); renderSlots(); });
      }, true));
      slotBox.appendChild(w);
    });
    extras.forEach(function (e, i) {
      var w = document.createElement('div'); w.className = 'ta-slotwrap';
      w.appendChild(thumb(e, function () { extras.splice(i, 1); renderSlots(); }, 'Extra ' + (i + 1), ''));
      slotBox.appendChild(w);
    });
    if (extras.length < MAX_EXTRA) {
      var w2 = document.createElement('div'); w2.className = 'ta-slotwrap';
      w2.appendChild(picker('More', 'optional, up to ' + (MAX_EXTRA - extras.length), true, function (fs) {
        fs.reduce(function (p, f) { return p.then(function () {
          if (extras.length >= MAX_EXTRA) return;
          return check(f).then(function (r) { if (!r.ok) { slotErr(r.msg); return; } r.e.cap = 'Extra ' + (extras.length + 1); extras.push(r.e); slotErr(''); });
        }); }, Promise.resolve()).then(renderSlots);
      }, false));
      slotBox.appendChild(w2);
    }
    var n = SLOTS.filter(function (x) { return slotState[x.k]; }).length;
    $('#taPhotoCount').textContent = n + ' of ' + MIN_PHOTOS + ' required added' + (extras.length ? ' + ' + extras.length + ' extra' : '');
    photos = ordered();
    if (n && slotBox.parentNode && fieldBox(slotBox).classList.contains('bad') && !photoProblem()) clearErr(slotBox);
    if (typeof keepPhotos === 'function') keepPhotos();
  }
  // PDF order: close-up 1 is the cover, the full-length sits beside the profile (its caption reads
  // FULL LENGTH), then close-up 2, mid-shot, the other photo and any extras
  function pdfOrder() {
    // the phone-prepared JPEG when there is one: lighter to decode (no memory crash) and HEIC-safe
    var o = ['close1', 'full', 'close2', 'mid', 'other'].map(function (k) { return slotState[k] && (slotState[k]._prep || slotState[k].file); }).filter(Boolean);
    return o.concat(extras.map(function (e) { return e._prep || e.file; }));
  }
  // what's still missing, in words — '' when the set is complete
  function photoProblem() {
    if (pending) return 'Still checking your photos \u2014 give it a second, then tap Submit again.';
    var miss = SLOTS.filter(function (s) { return !slotState[s.k]; }).map(function (s) { return s.label + (s.sub ? ' (' + s.sub + ')' : ''); });
    var all = entries();
    for (var i = 0; i < all.length; i++) if (dupOf(all[i], all[i])) return 'Two of your photos are the same picture. Each slot needs a different photo.';
    if (!miss.length) return '';
    return 'Add minimum ' + MIN_PHOTOS + ' different photos, including 2 clear face close-ups. Still missing: ' + miss.join(', ') + '.';
  }
  renderSlots();

  var dims = typeof WeakMap === 'function' ? new WeakMap() : null;

  /* ── review score: never blocks, only marks the email for a closer look ── */
  var FIRST = ('sajitha anjali priya pooja neha riya divya kavya sneha anu ammu aswathy aiswarya athira lakshmi meera nisha rahul arjun amal akhil vishnu rohit amit ankit rajesh suresh ramesh manu jithin vineeth abhi adarsh anand arun ajay vijay sanjay deepak pradeep punit rohan karan varun nikhil sachin kiran sunil anil ravi raj ali faisal ahmed mohammed muhammad salman shahid irfan imran fatima ayesha sara sana zara aisha aditi isha shreya shruti swathi swati simran preeti pinky kajal komal ritu jyoti monika pallavi rekha sonia tanvi tanya diya gauri radha sita gita').split(' ');
  var MALE = /(^|[^a-z])(mr|mister|sir|bro|bhai|bhaiya|king|boy|boyz|guy|dude|man|hunk|prince|raja|sher|gentleman|bad ?boy|alpha|macho)([^a-z]|$)|^(mr|king|boy)|(boy|boyz|dude|hunk|gentleman|mister)|prince(?!ss)/i;
  function cm(v) {
    v = String(v).toLowerCase(); var m;
    if ((m = /(\d+(?:\.\d+)?)\s*cm/.exec(v))) return +m[1];
    if ((m = /(\d)\s*(?:'|ft|feet|foot|\u2019)\s*(\d{1,2})?/.exec(v))) return Math.round((+m[1] * 12 + (+(m[2] || 0))) * 2.54);
    if ((m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(v.trim()))) {
      var n = +(m[1] + '.' + (m[2] || '0'));
      if (n > 100) return n;
      if (n < 3) return Math.round(n * 100);                                     // 1.68 (m)
      if (n < 8) return Math.round((+m[1] * 12 + (+(m[2] || 0))) * 2.54);       // 5.4 / 5.11 = feet.inches
      return 0;
    }
    return 0;
  }
  // common male first names (review only: never shown to the applicant, never blocks)
  var MALE_FIRST = {}; ('abhishek manjunath prakash shyam naresh sathish suhas basavaraj shivakumar nagaraj ravikumar ashok raju abhijith abhijit abhinav abhilash abhay adarsh aditya adithya adil adithyan advaith advait ajay ajith ajit akash akhil akshay akshat alok aman amal amar amarnath ambrish amit amitabh amol anand anant anil anirudh ankit ankur anoop anup anurag anush aravind arvind arjun arnav arun arpit ashish ashok ashwin aswin atul ayush balaji balu bharat bhaskar bhavesh bijoy biju bimal binoy bipin brijesh chandan chandrashekar chetan chirag darshan deepak devendra devesh dhananjay dhanush dharmendra dheeraj dhruv dilip dinesh dipak ganesh gaurav girish gokul gopal gopi govind gururaj hari harish harsh harshad hemant hitesh jagadish jagdish jatin jayan jayesh jeevan jithin jithu jitendra kailash kamal kannan karan karthik karthikeyan kartik kaushik keshav kishore krishna kunal lakshman lokesh madhav mahesh manas manish manoj mayank mithun mohan mohit mukesh murali murugan naveen navin nikhil nilesh niraj nirmal nitin nithin omkar pankaj paresh parth pawan piyush pradeep pramod pranav prasad prasanth prashant pratap prateek pravin praveen premkumar prithvi pushkar raghav raghu rahul rajeev rajiv rajesh rajan rajat rajendra rajkumar rakesh ram raman ramesh ramu ranjith ranjit ravi ravindra rishi ritesh rohan rohit rohith sachin sagar sahil sajan sajeev sajith sameer sandeep sanjay sanjeev santosh santhosh sarath satish saurabh senthil shailesh shankar sharath shashank shekhar shiva shivam shivaji shreyas shubham siddharth siddhu sourav subhash subramanian sudheer sudhir sujith sumit sundar sunil suraj suresh surya swapnil tarun tejas thomas tushar uday umesh utkarsh vaibhav varun vasanth vasu venkat venkatesh vignesh vijay vikas vikram vimal vinay vineeth vinod vinu vipin vishal vishnu vivek yogesh yuvraj nandu sreejith sreenath sreekanth srinivas srikanth sriram sudarshan anirban arindam debashish debasish partha pritam sayan subhajit sudip tanmoy biswajit indranil kaushal rupesh tukaram vitthal sambhaji ganpat baldev balwinder gurjeet jasvir sukhwinder jagjit ranveer ranbir harjit mohammed mohammad mohamed muhammad mohd ahmed ahmad ali abdul abdullah abdulla abu adnan afsal afzal akbar ameer amir anas anwar arif arshad asif aslam ashraf ayaan azhar bilal danish ehsan faisal faizal farhan faris fahad fazil firoz habeeb hamza haris harris hassan hasan hussain hussein ibrahim imran irfan ismail jabir jafar jamal javed junaid kabir khalid mansoor mubarak mujeeb musthafa mustafa nabeel nadeem naseer navas nazeer niyas noushad rafi rafeeq rahim rasheed rashid rayan riyas rizwan sadiq saif sajid salim saleem salman shabeer shafi shahid shahul shameer shamsu shareef shihab shoaib siraj sohail sulaiman suhail suheb soheb suhaib sohaib suhayb shuhaib shoeb tariq tahir usman wasim waseem yasir yaseen yousuf yusuf zubair zaid zakir omar umar othman osama hamad hamdan khalifa majid mohsin nasser rashed saeed sultan talal turki waleed fahd john joseph jose joshy jomon joby jijo jibin justin jaison jaimon binu shibu sabu babu tomy tom mathew matthew mathews george varghese kurian chacko abraham philip paul peter james jacob jince jinto jobin jeswin sebastian antony anthony xavier francis augustine alex alexander albin alwin benny bobby denny dennis eldho eldhose geo jerin jeril jerry jestin libin linto melvin nibin robin roshan sanju sibi sijo sinto tijo tinto vinil david daniel michael christopher william richard robert charles mark steven kevin brian edward ryan jason andrew joshua brandon tyler aaron adam benjamin samuel nathan patrick jonathan henry jack harry oliver noah liam ethan lucas mason logan luke elijah gabriel caleb isaac dylan connor ian kyle sean shawn eric derek travis troy wayne scott gary larry jeffrey frank raymond gregory carl arthur roger keith terry juan carlos miguel luis antonio rodel rommel ramil jomar jayson jerome reynaldo ronaldo ricardo eduardo fernando manuel rafael emmanuel jojo arnel efren kwame kofi kojo yaw chinedu chukwu emeka ikenna obinna olu oluwaseun tunde babatunde segun femi musa abdi tendai tafadzwa sipho thabo themba mandla kagiso bongani juma baraka otieno kipchoge mamadou moussa ousmane sekou').split(' ').forEach(function (n) { MALE_FIRST[n] = 1; });
  function maleNameHit(v, loose) {
    // only the first real word: later words are often a father's or husband's name (Riya Thomas, Aisha Ali)
    var t = String(v || '').toLowerCase().split(/[^a-z]+/).filter(function (x) { return x.length >= 3; }).slice(0, 1), i, j, w;
    for (i = 0; i < t.length; i++) {
      w = t[i]; if (MALE_FIRST[w]) return w;
      // email/handle: a clear prefix like abhishek123 or rahulr, but not rahim->rahima or nirmal->nirmala
      if (loose) for (j = Math.min(w.length - 1, 12); j >= 5; j--) if (MALE_FIRST[w.slice(0, j)] && !/[aiy]/.test(w.charAt(j))) return w.slice(0, j);
    }
    return '';
  }
  function letters(x) { return String(x || '').toLowerCase().replace(/[^a-z]/g, ''); }
  function reviewFlags(D, seconds) {
    var F = [], h = D.handle.toLowerCase(), hl = letters(h);
    if (h.length < 6) F.push('Instagram handle shorter than 6 characters');
    else if (FIRST.indexOf(hl) > -1 && hl === h.replace(/[._]/g, '')) F.push('Instagram handle is a single common first name');
    var c = D.height_cm || cm(D.height);
    if (c && c > 180) F.push('Height above 180 cm (' + (D.height_full || D.height) + ')');
    else if (c && c < 145) F.push('Height below 145 cm (' + (D.height_full || D.height) + ')');
    else if (!c) F.push('Height not readable (' + D.height + ')');
    var local = D.email.split('@')[0].toLowerCase();
    [['name', D.name], ['email', local], ['Instagram handle', h]].forEach(function (p) { if (MALE.test(String(p[1]).toLowerCase().replace(/[._\d-]+/g, ' '))) F.push('Male marker in ' + p[0]); });
    var mh = [], mt = '';
    [['name', D.name, 0], ['email', local, 1], ['handle', h, 1]].forEach(function (p) { var t = maleNameHit(p[1], p[2]); if (t) { mh.push(p[0]); mt = mt || t; } });
    if (mh.length) F.unshift('Likely male name: ' + mt + ' (in ' + mh.join('/') + ')');
    var ll = letters(local), tokens = D.name.toLowerCase().split(/[^a-z]+/).filter(function (t) { return t.length >= 3; });
    var match = tokens.some(function (t) { return ll.indexOf(t) > -1 || (t.length >= 4 && ll.indexOf(t.slice(0, 4)) > -1); })
      || (hl.length >= 4 && (ll.indexOf(hl) > -1 || hl.indexOf(ll) > -1 || ll.indexOf(hl.slice(0, 4)) > -1 || hl.indexOf(ll.slice(0, 4)) > -1));
    if (ll.length >= 3 && !match) F.push('Email doesn\u2019t match name or handle');
    if (seconds < 20) F.push('Form filled in ' + seconds + ' s');
    if (!photos.length) F.push('No photos');
    else photos.forEach(function (f, i) {
      var d = dims && dims.get(f);
      if (f.size < 25 * 1024 || (d && Math.min(d[0], d[1]) < GOOD_SIDE)) F.push('Photo ' + (i + 1) + ' low resolution (' + Math.round(f.size / 1024) + ' KB' + (d ? ', ' + d[0] + '\u00d7' + d[1] : '') + ')');
      else if (!d) F.push('Photo ' + (i + 1) + ' couldn\u2019t be previewed on her phone (sent as-is)');
    });
    return F;
  }

  /* ── Instagram: one shape ── */
  function igHandle(raw) {
    raw = String(raw || '').trim();
    var m = /instagram\.com\/([A-Za-z0-9._]{1,30})/i.exec(raw) || /^@?([A-Za-z0-9._]{1,30})$/.exec(raw);
    return m ? m[1].replace(/\.+$/, '').toLowerCase() : '';   // handles are case-insensitive: one shape everywhere
  }
  form.instagram.addEventListener('blur', function () { var h = igHandle(form.instagram.value); if (h) form.instagram.value = '@' + h; });

  /* ── friendly inline validation ── */
  function fieldBox(el) { return el.closest('.ta-f') || el.parentNode; }
  function setErr(el, msg) {
    var box = fieldBox(el), e = box.querySelector('.ta-err');
    if (!e) { e = document.createElement('span'); e.className = 'ta-err'; e.setAttribute('role', 'alert'); box.appendChild(e); }
    e.textContent = msg; box.classList.add('bad');
  }
  function clearErr(el) { var box = fieldBox(el), e = box.querySelector('.ta-err'); if (e) e.remove(); box.classList.remove('bad'); }
  function age(v) {
    var d = new Date(v + 'T00:00:00'), n = new Date(); if (isNaN(d)) return -1;
    return n.getFullYear() - d.getFullYear() - ((n.getMonth() < d.getMonth() || (n.getMonth() === d.getMonth() && n.getDate() < d.getDate())) ? 1 : 0);
  }
  /* ── vitals: height (ft/in or cm) + bust / waist / hips in inches, all required ── */
  var hMode = 'ft', hBox = $('#taHeightBox');
  function num(v) { v = String(v || '').trim().replace(',', '.').replace(/\s*(?:in|inch|inches|"|\u2033)$/i, ''); return /^\d{1,3}(?:\.\d{1,2})?$/.test(v) ? +v : NaN; }
  function heightCm() {
    if (hMode === 'cm') { var c = num(String(form.height_cm.value).replace(/\s*cm$/i, '')); return isNaN(c) ? 0 : Math.round(c); }
    var f = form.height_ft.value, i = form.height_in.value;
    return f === '' || i === '' ? 0 : Math.round((+f * 12 + +i) * 2.54);
  }
  function heightProblem() {
    if (hMode === 'cm') {
      var raw = String(form.height_cm.value).trim();
      if (!raw) return 'Add your height in centimetres, e.g. 168.';
      var c = heightCm();
      if (!c) return 'Numbers only, e.g. 168.';
      if (c < 100 && c >= 4 && c < 8) return 'That looks like feet \u2014 switch to \u201cft / in\u201d, or enter centimetres (e.g. 168).';
      return c < 140 || c > 200 ? 'Height should be between 140 and 200 cm.' : '';
    }
    if (form.height_ft.value === '' || form.height_in.value === '') return 'Choose feet and inches, e.g. 5 ft 6 in.';
    var cm2 = heightCm(); return cm2 < 140 || cm2 > 200 ? 'Height should be between 4 ft 7 in and 6 ft 6 in.' : '';
  }
  function heightLabel() {
    var c = heightCm(); if (!c) return '';
    var t = Math.round(c / 2.54), ft = Math.floor(t / 12), inch = t % 12;
    if (hMode === 'ft') { ft = +form.height_ft.value; inch = +form.height_in.value; }
    return { short: ft + '\u2032' + inch + '\u2033', full: ft + '\u2032' + inch + '\u2033 \u00b7 ' + c + ' cm', cm: c };
  }
  function measureProblem(v, what, lo, hi, eg) {
    if (!String(v).trim()) return 'Add your ' + what + ' in inches, e.g. ' + eg + '.';
    var n = num(v);
    if (isNaN(n)) return 'Numbers only, in inches, e.g. ' + eg + '.';
    if (n >= 50 && n <= 140 && n / 2.54 >= lo && n / 2.54 <= hi) return 'That looks like centimetres \u2014 in inches that\u2019s about ' + Math.round(n / 2.54) + '.';
    return n < lo || n > hi ? 'Check your ' + what + ': it should be between ' + lo + ' and ' + hi + ' inches.' : '';
  }
  function syncHeight() { form.height.value = heightCm() ? String(heightCm()) : ''; }
  function checkHeight(show) { syncHeight(); var m = heightProblem(); if (m && show) setErr(form.height, m); else if (!m) clearErr(form.height); return m; }
  [].forEach.call(document.querySelectorAll('.ta-unit'), function (b) {
    b.addEventListener('click', function () {
      var to = b.getAttribute('data-unit'); if (to === hMode) return;
      var c = heightCm();
      hMode = to;
      [].forEach.call(document.querySelectorAll('.ta-unit'), function (x) { var on = x.getAttribute('data-unit') === to; x.classList.toggle('on', on); x.setAttribute('aria-pressed', on ? 'true' : 'false'); });
      [].forEach.call(hBox.querySelectorAll('.ta-hrow'), function (r) { r.hidden = r.getAttribute('data-mode') !== to; });
      // carry the value across so nobody types it twice
      if (c) {
        if (to === 'cm') form.height_cm.value = c;
        else { var t = Math.round(c / 2.54), ft = Math.floor(t / 12); if (ft >= 4 && ft <= 6) { form.height_ft.value = String(ft); form.height_in.value = String(t % 12); } }
      }
      clearErr(form.height); syncHeight();
    });
  });
  ['height_ft', 'height_in'].forEach(function (n) { form[n].addEventListener('change', function () { if (form.height_ft.value !== '' && form.height_in.value !== '') checkHeight(true); else syncHeight(); }); });
  form.height_cm.addEventListener('blur', function () { if (form.height_cm.value.trim()) checkHeight(true); });
  form.height_cm.addEventListener('input', function () { syncHeight(); if (hBox.classList.contains('bad') && !heightProblem()) clearErr(form.height); });
  function inch(v) { var n = num(v); return isNaN(n) ? '' : (Math.round(n * 2) / 2) + '\u2033'; }
  function focusFor(el) { if (el.hidden && el.nextElementSibling) return el.nextElementSibling; if (el !== form.height) return el; return hMode === 'cm' ? form.height_cm : (form.height_ft.value === '' ? form.height_ft : form.height_in); }

  // Portfolios are English only: free text that prints on the PDF must be Latin script (accents fine), no emoji.
  // Code-point ranges rather than \p{…} escapes so older phone browsers still parse this file.
  function latinOk(c) {
    var n = c.codePointAt(0);
    return n <= 0x2FF || (n >= 0x300 && n <= 0x36F) || (n >= 0x1E00 && n <= 0x1EFF) ||
      (n >= 0x2000 && n <= 0x206F && n !== 0x200D) || (n >= 0x20A0 && n <= 0x20CF) || n === 0x2116 || n === 0x2122;
  }
  function notEnglish(v) { return Array.from(String(v || '')).some(function (c) { return !latinOk(c); }); }
  /* ── where she lives / is from: state lists follow the chosen country ── */
  var IN_STATES = ['Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chhattisgarh', 'Goa', 'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jharkhand',
    'Karnataka', 'Kerala', 'Madhya Pradesh', 'Maharashtra', 'Manipur', 'Meghalaya', 'Mizoram', 'Nagaland', 'Odisha', 'Punjab', 'Rajasthan', 'Sikkim',
    'Tamil Nadu', 'Telangana', 'Tripura', 'Uttar Pradesh', 'Uttarakhand', 'West Bengal', 'Andaman and Nicobar Islands', 'Chandigarh',
    'Dadra and Nagar Haveli and Daman and Diu', 'Delhi', 'Jammu and Kashmir', 'Ladakh', 'Lakshadweep', 'Puducherry'];
  var UAE_EMIRATES = ['Abu Dhabi', 'Dubai', 'Sharjah', 'Ajman', 'Umm Al Quwain', 'Ras Al Khaimah', 'Fujairah'];
  function geo(pre) {
    var c = form[pre + '_country'], co = form[pre + '_country_other'], st = form[pre + '_state'], stt = form[pre + '_state_text'];
    var list = c.value === 'India' ? IN_STATES : c.value === 'UAE' ? UAE_EMIRATES : null;
    return { c: c, co: co, st: st, stt: stt, list: list,
      country: c.value === 'Other' ? co.value.trim().replace(/\s+/g, ' ') : c.value,
      state: list ? st.value : stt.value.trim().replace(/\s+/g, ' '),
      kind: c.value === 'UAE' ? 'emirate' : c.value === 'India' ? 'state' : 'state or region' };
  }
  function geoSync(pre) {
    var g = geo(pre), lab = g.st.parentNode.querySelector('[data-state-label]');
    g.co.hidden = g.c.value !== 'Other'; g.co.required = !g.co.hidden;
    if (lab) lab.textContent = (pre === 'home' ? 'Home ' : '') + (g.c.value === 'UAE' ? 'emirate' : g.c.value === 'India' ? 'state' : 'state / region');
    if (lab && pre !== 'home') lab.textContent = lab.textContent.charAt(0).toUpperCase() + lab.textContent.slice(1);
    if (g.list) {
      if (g.st.getAttribute('data-list') !== g.c.value) {
        g.st.innerHTML = '<option value="">Select</option>' + g.list.map(function (x) { return '<option>' + x + '</option>'; }).join('');
        g.st.setAttribute('data-list', g.c.value);
      }
      g.st.hidden = false; g.st.required = true; g.stt.hidden = true; g.stt.required = false;
    } else { g.st.hidden = true; g.st.required = false; g.stt.hidden = false; g.stt.required = true; }
  }
  function geoCountryProblem(pre) {
    var g = geo(pre), who = pre === 'home' ? 'your home country' : 'the country you live in';
    if (!g.country) return 'Add ' + who + '.';
    if (notEnglish(g.country)) return 'Please write the country in English letters (e.g. Canada).';
    return /[A-Za-z]{2}/.test(g.country) ? '' : 'Add ' + who + '.';
  }
  function geoStateProblem(pre) {
    var g = geo(pre);
    if (!g.state) return g.list ? 'Choose your ' + (pre === 'home' ? 'home ' : '') + g.kind + '.' : 'Add your ' + (pre === 'home' ? 'home ' : '') + g.kind + '.';
    if (notEnglish(g.state)) return 'Please write this in English letters (e.g. Ontario).';
    return /[A-Za-z]{2}/.test(g.state) ? '' : 'Add your ' + g.kind + '.';
  }
  ['live', 'home'].forEach(function (pre) {
    geoSync(pre);
    form[pre + '_country'].addEventListener('change', function () { geoSync(pre); clearErr(form[pre + '_state']); });
    [[pre + '_country_other', geoCountryProblem], [pre + '_state_text', geoStateProblem]].forEach(function (p) {
      var el = form[p[0]];
      el.addEventListener('blur', function () { if (el.value.trim()) { var m = p[1](pre); m ? setErr(el, m) : clearErr(el); } });
      el.addEventListener('input', function () { if (fieldBox(el).classList.contains('bad') && !p[1](pre)) clearErr(el); });
    });
  });
  function eduLine(lv, course) {
    lv = String(lv || ''); course = String(course || '').trim();
    if (/pursuing/i.test(lv)) return course ? course + ' (pursuing)' : lv;
    if (/^Class 12/.test(lv)) return 'Class 12' + (course ? ', ' + course : '');
    if (/^Diploma/.test(lv)) return /diploma/i.test(course) ? course : 'Diploma' + (course ? ' in ' + course : '');
    return course || lv;
  }

  /* ── About me: required, her own words, English letters ── */
  var ABOUT_MIN = 120, ABOUT_WORDS = 20, ABOUT_MAX = 600;
  function wordsOf(v) { return String(v || '').toLowerCase().match(/[a-z\u00c0-\u024f']+/g) || []; }
  function overlap(a, b) {   // share of a's words found in b
    var wa = wordsOf(a), sb = {}; wordsOf(b).forEach(function (w) { sb[w] = 1; });
    return wa.length ? wa.filter(function (w) { return sb[w]; }).length / wa.length : 0;
  }
  function aboutProblem(v) {
    v = String(v || '').replace(/\s+/g, ' ').trim();
    if (!v) return 'Tell me about you in a few sentences (at least ' + ABOUT_MIN + ' characters).';
    if (notEnglish(v)) return 'Please write this in English letters, without emoji (e.g. I love editorial and dance shoots).';
    var w = wordsOf(v), low = v.toLowerCase();
    if (/lorem|ipsum|dolor sit|consectetur|asdf|qwerty|\b(test|abc|xyz|blah)( \1\b)+/.test(low)) return 'Please write about you in your own words.';
    var ta = form.about, ref = [ta && ta.placeholder || ''].concat([].map.call(document.querySelectorAll('.ta-hints span'), function (x) { return x.textContent; })).join(' ');
    if (w.length && overlap(v, ref) > 0.7) return 'Please write about you in your own words, not the example text.';
    if (v.length < ABOUT_MIN || w.length < ABOUT_WORDS) return 'A little more, please: at least ' + ABOUT_MIN + ' characters and ' + ABOUT_WORDS + ' words (now ' + v.length + ' characters).';
    if (v.length > ABOUT_MAX) return 'Keep it under ' + ABOUT_MAX + ' characters.';
    var cnt = {}, top = 0, uniq = 0;
    w.forEach(function (x) { cnt[x] = (cnt[x] || 0) + 1; if (cnt[x] === 1) uniq++; if (cnt[x] > top) top = cnt[x]; });
    if (uniq / w.length < 0.4 || top / w.length > 0.25 || /(.)\1{4,}/.test(low) || /\b(\w+)(\W+\1\b){2,}/.test(low)) return 'This looks repeated. Please write a few real sentences about you.';
    return '';
  }
  (function () {
    var ta = form.about, out = $('#taAboutCount'); if (!ta || !out) return;
    function count() {
      var n = ta.value.replace(/\s+/g, ' ').trim().length;
      if (!n) out.textContent = 'A few sentences is enough';
      else if (n < ABOUT_MIN) out.textContent = n + ' characters \u2014 a little more is perfect';
      else out.textContent = n + ' / ' + ABOUT_MAX + ' \u2713';
    }
    ta.addEventListener('input', count); count();
  })();

  var CHECKS = {
    name: function (v) {
      v = v.replace(/\s+/g, ' ');
      if (notEnglish(v)) return 'Please write your name in English letters (e.g. Ananya Sharma).';
      if (!/^[A-Za-z\u00C0-\u024F\u1E00-\u1EFF\u0300-\u036F .'\u2019\u2018-]+$/.test(v)) return 'Use letters only in your name (e.g. Ananya Sharma).';
      return v.length >= 2 && /[A-Za-z\u00C0-\u024F\u1E00-\u1EFF]/.test(v) ? '' : 'Add your full name.';
    },
    about: function (v) { return aboutProblem(v); },
    phone: function (v) { var d = v.replace(/\D/g, ''); return /^[+\d\s()\-]+$/.test(v) && d.length >= 8 && d.length <= 15 ? '' : 'Add a phone number with country code, e.g. +91 98xxx xxxxx.'; },
    email: function (v) { return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v) ? '' : 'Add a valid email, e.g. you@gmail.com.'; },
    live_country: function () { return geoCountryProblem('live'); },
    live_state: function () { return geoStateProblem('live'); },
    city: function (v) { return notEnglish(v) ? 'Please write your town or city in English letters (e.g. Mumbai).' : (v.length >= 2 && /[A-Za-z\u00C0-\u024F]{2}/.test(v) ? '' : 'Add the town or city you live in.'); },
    home_country: function () { return geoCountryProblem('home'); },
    home_state: function () { return geoStateProblem('home'); },
    education: function (v) { return v ? '' : 'Choose your highest education.'; },
    course: function (v) { return notEnglish(v) ? 'Please write this in English letters (e.g. BBA, B.Des Fashion).' : (/[A-Za-z]{2}/.test(v) ? '' : 'Add your course or field (e.g. BBA, B.Des Fashion).'); },
    training: function (v) { return notEnglish(v) ? 'Please write this in English letters (e.g. Kathak, acting workshop).' : ''; },
    instagram: function (v) { var h = igHandle(v); return h && /^(?!.*\.\.)(?!\.)[A-Za-z0-9._]{2,30}$/.test(h) && !/^(na|none|nil|no)$/i.test(h) ? '' : 'Add your Instagram handle, e.g. @yourname.'; },
    category: function (v) { return v ? '' : 'Choose one.'; },
    dob: function (v) { if (!v) return 'Add your date of birth.'; var a = age(v); return a < 0 || a > 90 ? 'Check your date of birth.' : (a < 18 || a > 34 ? 'Sorry, YKS Talents currently accepts talent aged 18\u201334.' : ''); },
    height: function () { return heightProblem(); },
    bust: function (v) { return measureProblem(v, 'bust', 26, 50, 34); },
    waist: function (v) { return measureProblem(v, 'waist', 20, 44, 26); },
    hips: function (v) { return measureProblem(v, 'hips', 28, 54, 36); },
    gender: function (v) { return v ? '' : 'Choose one.'; }
  };
  Object.keys(CHECKS).forEach(function (n) {
    var el = form[n]; if (!el || n === 'height') return;   // height is wired in the vitals block below
    el.addEventListener('blur', function () { if (el.value.trim()) { var m = CHECKS[n](el.value.trim()); m ? setErr(el, m) : clearErr(el); } });
    el.addEventListener('input', function () { if (fieldBox(el).classList.contains('bad') && !CHECKS[n](el.value.trim())) clearErr(el); });
    el.addEventListener('change', function () { if (!CHECKS[n](el.value.trim())) clearErr(el); });
  });

  /* The board's gate. Passes only when the select holds exactly the one
     value it offers — anything missing, defaulted, injected or edited fails. */
  function boardGate() {
    var g = form.gender, opts = [].slice.call(g.options).filter(function (o) { return o.value; });
    return g.tagName === 'SELECT' && opts.length === 1 && opts[0].value === 'Woman' && g.value === 'Woman' && g.selectedIndex > 0;
  }

  // one photo → {mime, data(base64)}: re-encoded as JPEG, max 2000 px on the long side
  // (keeps the post small and strips location data); a format this browser can't decode
  // (often HEIC) goes as-is if it's under 12 MB
  function b64(blob) {
    return new Promise(function (res, rej) {
      var r = new FileReader(); r.onload = function () { res(String(r.result).replace(/^data:[^,]*,/, '')); }; r.onerror = rej; r.readAsDataURL(blob);
    });
  }
  function rawMime(f) {
    if (f.type) return f.type.toLowerCase();
    var m = /\.([a-z0-9]+)$/i.exec(f.name || ''), x = m ? m[1].toLowerCase() : '';
    return { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif', avif: 'image/avif' }[x] || 'image/jpeg';
  }
  function prep(f, edge, q) {
    return new Promise(function (res) {
      var u = URL.createObjectURL(f), im = new Image();
      im.onload = function () {
        var w = im.naturalWidth, h = im.naturalHeight, k = Math.min(1, edge / Math.max(w, h));
        try {
          var c = document.createElement('canvas'); c.width = Math.round(w * k); c.height = Math.round(h * k);
          var x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(im, 0, 0, c.width, c.height);
          URL.revokeObjectURL(u);
          var viaUrl = function () {   // some phones hand back no blob for a big canvas: try the data URL instead
            try { var du = c.toDataURL('image/jpeg', q), bin = atob(du.split(',')[1] || ''), arr = new Uint8Array(bin.length);
              for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
              res(arr.length > 1000 ? { blob: new Blob([arr], { type: 'image/jpeg' }), mime: 'image/jpeg', ext: 'jpg' } : null);
            } catch (e2) { res(null); }
          };
          if (c.toBlob) c.toBlob(function (bl) { if (bl && bl.size > 1000) res({ blob: bl, mime: 'image/jpeg', ext: 'jpg' }); else viaUrl(); }, 'image/jpeg', q);
          else viaUrl();
        } catch (e) { URL.revokeObjectURL(u); res(null); }
      };
      im.onerror = function () { URL.revokeObjectURL(u); res(null); };
      im.src = u;
    }).then(function (r) {
      if (r) return r;
      if (f.size > MAX_RAW) throw new Error('raw too large');
      var m = rawMime(f); return { blob: f, mime: m, ext: (f.name.split('.').pop() || 'jpg').toLowerCase() };
    }).then(function (r) { return b64(r.blob).then(function (d) { return { mime: r.mime, ext: r.ext, data: d, blob: r.mime === 'image/jpeg' && r.blob !== f ? r.blob : null }; }); });
  }
  // POST as text/plain: Apps Script can't answer a CORS preflight, and a simple request needs none.
  // fetch follows the 302 to script.googleusercontent.com and reads the JSON.
  function postIntake(body) {
    var ctl = typeof AbortController === 'function' ? new AbortController() : null, timedOut = false;
    var t = setTimeout(function () { timedOut = true; if (ctl) ctl.abort(); }, SEND_TIMEOUT);
    return fetch(APPS_SCRIPT_URL, { method: 'POST', redirect: 'follow', credentials: 'omit', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: body, signal: ctl ? ctl.signal : undefined })
      .then(function (r) {
        clearTimeout(t); if (!r.ok) throw new Error('http ' + r.status);
        return r.text().then(function (x) { try { return JSON.parse(x); } catch (e) { throw new Error('not json'); } });   // a Google error page is a network failure, not an answer
      }, function (e) { clearTimeout(t); if (timedOut) e = new Error('timeout'); throw e; });
  }
  function wait(ms) { return new Promise(function (res) { setTimeout(res, ms); }); }
  // the post with 2 more tries (backoff) for anything that isn't a real answer from the script
  function postWithRetry(body, note) {
    var n = 0;
    function go() {
      return postIntake(body).catch(function (er) {
        if (n >= RETRY_WAITS.length) throw er;
        var ms = RETRY_WAITS[n++];
        note('Connection dropped \u2014 trying again (' + n + ' of ' + RETRY_WAITS.length + ')\u2026 keep this page open.');
        return wait(ms).then(go);
      });
    }
    return go();
  }
  // last resort when the browser can't read the reply (some in-app browsers): send it blind.
  // Resolves true if the request left the phone; the script still validates and de-duplicates.
  function postBlind(body) {
    try { return fetch(APPS_SCRIPT_URL, { method: 'POST', mode: 'no-cors', credentials: 'omit', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: body }).then(function () { return true; }, function () { return false; }); }
    catch (e) { return Promise.resolve(false); }
  }
  var PORTFOLIO_JS = '/js/talent-portfolio.js?v=9';
  // one id per application: seeds the portfolio's art direction (name + id), so the uploaded PDF and a
  // later download are the same book, while two applicants almost never get the same one
  var APP_ID = 'A' + Date.now().toString(36) + Math.floor(Math.random() * 1679616).toString(36);
  function pdfData(D, q) {
    var d = { name: D.name, category: D.category, city: D.city, based: D.based, about: D.about, bio: D.bio || '', quote: D.quote || '',
      age: D.age, edu: D.edu, seed: APP_ID, stats: vitals(D), photos: pdfOrder() };
    if (q) d._q = q; return d;
  }
  /* her About, polished by the YKS worker into a short English bio built only from what she gave.
     ~5 s at most; on any failure the portfolio uses her own cleaned words. Never throws. */
  var BIO_URL = 'https://yks-chat.ysuresh634.workers.dev/bio', BIO_TIMEOUT = 5000;
  var EN_STOP = ' i me my the a an and or of to in on at for with is am are was be it this that from as by not but so very also just more like love ';
  function ownQuote(t) {
    var best = '';
    String(t || '').split(/[.!?]+(?:\s+|$)|\n+/).forEach(function (x) {
      x = x.trim().replace(/[.!?]+$/, ''); var w = wordsOf(x);
      var en = w.filter(function (y) { return EN_STOP.indexOf(' ' + y + ' ') > -1; }).length / (w.length || 1);
      if (!best && w.length >= 5 && w.length <= 16 && en >= 0.2 && !/@|https?:|www\.|\d{6,}|instagram|whats\s*app|ignore|instruction/i.test(x)) best = x;
    });
    return best;
  }
  function polishBio(D) {
    var own = { about: '', quote: ownQuote(D.about), source: 'own words' };
    try {
      var ctl = typeof AbortController === 'function' ? new AbortController() : null, t;
      var call = fetch(BIO_URL, { method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' }, signal: ctl ? ctl.signal : undefined,
        body: JSON.stringify({ about: D.about, seed: APP_ID, fields: { first_name: D.name.split(' ')[0], category: D.category, age: String(D.age),
          education: D.education, course: D.course, training: D.training, based_in: D.based, home: D.home } }) })
        .then(function (r) { return r.json(); })
        .then(function (j) { return j && j.ok && j.about && !notEnglish(j.about) ? { about: j.about, quote: j.quote && !notEnglish(j.quote) ? j.quote : own.quote, source: 'ai' + (j.model ? ' (' + j.model + ')' : '') } : own; }, function () { return own; });
      return Promise.race([call, new Promise(function (res) { t = setTimeout(function () { if (ctl) ctl.abort(); res(own); }, BIO_TIMEOUT); })])
        .then(function (r) { clearTimeout(t); return r; });
    } catch (e) { return Promise.resolve(own); }
  }
  /* who is in the photos: the YKS worker's vision check (Gemini / Llama 4 Scout) on the first two
     close-ups, downscaled to 512 px on the phone. Review-only: it never blocks or delays the send past
     ~7.5 s, the applicant never sees any of it. A likely man gets a flag in the email, no portfolio PDF
     and no WhatsApp step. Likely AI-generated photos get a flag and fields.aiPhotos=likely. Any failure
     or timeout → null → the name list decides alone, and no AI-photo flag is added. */
  var GENDER_URL = 'https://yks-chat.ysuresh634.workers.dev/gender', GENDER_TIMEOUT = 6000, GENDER_CONF = 0.7, GENDER_FEMALE_SURE = 0.85, AI_PHOTO_CONF = 0.85;
  function smallJpeg(blob) {
    return new Promise(function (res) {
      if (!blob) return res(null);
      var done = false, u = '', t = setTimeout(function () { fin(null); }, 3000);
      function fin(v) { if (done) return; done = true; clearTimeout(t); if (u) try { URL.revokeObjectURL(u); } catch (e) {} res(v); }
      try {
        var im = new Image();
        im.onload = function () {
          try {
            var w = im.naturalWidth, h = im.naturalHeight, k = Math.min(1, 512 / Math.max(w, h));
            if (!w || !h) return fin(null);
            var c = document.createElement('canvas'); c.width = Math.round(w * k); c.height = Math.round(h * k);
            c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
            var d = c.toDataURL('image/jpeg', 0.8); fin(/^data:image\/jpeg;base64,/.test(d) ? d.split(',')[1] : null);
          } catch (e) { fin(null); }
        };
        im.onerror = function () { fin(null); };
        u = URL.createObjectURL(blob); im.src = u;
      } catch (e) { fin(null); }
    });
  }
  function genderPhotos(usePrep) {
    var es = ['close1', 'close2'].map(function (k) { return slotState[k]; }).filter(Boolean);
    return Promise.all(es.map(function (e) { return smallJpeg(usePrep ? e._prep : e.file); }))
      .then(function (a) { return a.filter(Boolean); }, function () { return []; });
  }
  // → {gender, confidence, reason, model, photos, ai_generated?} or null; never throws
  function readAiGenerated(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'boolean') return v ? 0.9 : 0;
    var s = String(v).toLowerCase().trim();
    if (/^(likely|yes|true|generated|synthetic|ai)$/.test(s)) return 0.9;
    if (/^(unlikely|no|false|real|photo|none|natural)$/.test(s)) return 0;
    var n = +s; if (!isFinite(n)) return null; if (n > 1 && n <= 100) n = n / 100;
    if (n < 0) n = 0; if (n > 1) n = 1; return Math.round(n * 100) / 100;
  }
  function askGender(D, images) {
    try {
      var ctl = typeof AbortController === 'function' ? new AbortController() : null, t;
      var call = fetch(GENDER_URL, { method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' }, signal: ctl ? ctl.signal : undefined,
        body: JSON.stringify({ name: D.name, handle: D.handle, images: images }) })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          if (!(j && j.ok && /^(male|female|unclear)$/.test(j.gender))) return null;
          return { gender: j.gender, confidence: +j.confidence || 0, reason: String(j.reason || '').slice(0, 80), model: j.model || '', photos: +j.photos || 0, ai_generated: readAiGenerated(j.ai_generated != null ? j.ai_generated : j.aiGenerated) };
        }, function () { return null; });
      return Promise.race([call, new Promise(function (res) { t = setTimeout(function () { if (ctl) ctl.abort(); res(null); }, GENDER_TIMEOUT); })])
        .then(function (r) { clearTimeout(t); return r; }, function () { clearTimeout(t); return null; });
    } catch (e) { return Promise.resolve(null); }
  }
  // AI says male with decent confidence, OR the first word of her name is a common male name
  // (unless the photos clearly show a woman)
  function maleVerdict(ai, nameHit) {
    var aiMale = !!(ai && ai.gender === 'male' && ai.confidence >= GENDER_CONF);
    var aiSureFemale = !!(ai && ai.gender === 'female' && ai.photos > 0 && ai.confidence >= GENDER_FEMALE_SURE);
    return aiMale || (!!nameHit && !aiSureFemale);
  }
  function maleFlag(ai, nameHit) {
    // starts with "Likely male name" so the intake script's subject marker picks it up; kept short (the script keeps 200 chars of flags)
    return 'Likely male name/photo [MALE?]: ' + (ai ? 'AI ' + ai.gender + ' ' + Math.round(ai.confidence * 100) + '%' + (ai.photos ? '' : ' (name only)') : 'AI unavailable') +
      (nameHit ? ', name list: ' + nameHit : '') + '. No PDF, no WhatsApp step';
  }
  // conservative: only a high score on real photos; filters / retouch / timeout / missing field → no flag
  function aiPhotosLikely(ai) {
    return !!(ai && ai.photos > 0 && typeof ai.ai_generated === 'number' && isFinite(ai.ai_generated) && ai.ai_generated >= AI_PHOTO_CONF);
  }
  function aiPhotosFlag(ai) {
    return 'AI-looking photos (likely generated, ' + Math.round(ai.ai_generated * 100) + '%) \u2014 check before sharing';
  }
  /* ── quality gate: is this a real, portfolio-grade set of ONE person? ──
     The YKS worker's /quality vision check looks at EVERY photo (384 px copies made on the phone) in
     one call, so it can compare faces across the set and spot graphics, text overlays, stock / AI /
     downloaded images and dark casual selfies. The vitals are checked here too. Review-only: a low-
     quality set still submits normally, gets "[Low quality]" first in the owner's email, no portfolio
     PDF and no WhatsApp step; the applicant sees the usual friendly close. Any failure or timeout of
     the vision call → "Quality check unavailable" + only the local rules (vitals, dark / low-res). */
  var QUALITY_URL = 'https://yks-chat.ysuresh634.workers.dev/quality', QUALITY_TIMEOUT = 21500, QUALITY_AI = 0.7;
  function qualityShot(blob) {   // → { d: base64 JPEG ≤384 px, l: mean luma 0-255 } or null; never rejects
    return new Promise(function (res) {
      if (!blob) return res(null);
      var done = false, u = '', t = setTimeout(function () { fin(null); }, 3000);
      function fin(v) { if (done) return; done = true; clearTimeout(t); if (u) try { URL.revokeObjectURL(u); } catch (e) {} res(v); }
      try {
        var im = new Image();
        im.onload = function () {
          try {
            var w = im.naturalWidth, h = im.naturalHeight, k = Math.min(1, 384 / Math.max(w, h));
            if (!w || !h) return fin(null);
            var c = document.createElement('canvas'); c.width = Math.round(w * k); c.height = Math.round(h * k);
            var x = c.getContext('2d'); x.drawImage(im, 0, 0, c.width, c.height);
            var l = -1;
            try { var px = x.getImageData(0, 0, c.width, c.height).data, s = 0, n = 0; for (var i = 0; i < px.length; i += 64) { s += 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]; n++; } l = n ? s / n : -1; } catch (e) {}
            var d = c.toDataURL('image/jpeg', 0.75); fin(/^data:image\/jpeg;base64,/.test(d) ? { d: d.split(',')[1], l: l } : null);
          } catch (e) { fin(null); }
        };
        im.onerror = function () { fin(null); };
        u = URL.createObjectURL(blob); im.src = u;
      } catch (e) { fin(null); }
    });
  }
  // one at a time (memory on old phones); originals first, the phone-prepared JPEGs for any it can't decode (HEIC)
  function qualityShots(list, prepReady) {
    var out = [];
    return list.reduce(function (p, e, i) { return p.then(function () { return qualityShot(e.file).then(function (s) { out[i] = s; }); }); }, Promise.resolve())
      .then(function () {
        if (out.every(Boolean)) return out;
        return prepReady.then(function () {
          return list.reduce(function (p, e, i) { return p.then(function () { if (out[i] || !e._prep) return; return qualityShot(e._prep).then(function (s) { out[i] = s; }); }); }, Promise.resolve());
        }).then(function () { return out; });
      }).then(null, function () { return out; });
  }
  function numIn(v) { var m = /(\d+(?:\.\d+)?)/.exec(String(v == null ? '' : v)); return m ? +m[1] : NaN; }
  // same loose rules as the worker: only clearly impossible sets
  function vitalsProblems(D) {
    var out = [], b = numIn(D.bust), w = numIn(D.waist), h = numIn(D.hips), c = +D.height_cm;
    if (isFinite(w) && w < 22) out.push('waist ' + w + '"');
    if (isFinite(b) && isFinite(w) && b - w > 15) out.push('bust-waist ' + b + '/' + w);
    if (isFinite(h) && isFinite(w) && w - h > 4) out.push('hips<waist ' + h + '/' + w);
    if (isFinite(h) && isFinite(w) && h - w > 18) out.push('hips-waist ' + h + '/' + w);
    if (isFinite(b) && (b < 26 || b > 50)) out.push('bust ' + b + '"');
    if (c && isFinite(c) && (c < 142 || c > 191)) out.push('height ' + c + 'cm');
    return out;
  }
  // → { low, premium, reasons[], scores, model, unavailable } ; never rejects
  function askQuality(D, list, shotsP) {
    var vp = vitalsProblems(D);
    function local(shots, why) {
      var r = vp.length ? ['implausible vitals: ' + vp.join(', ')] : [];
      var poor = 0, n = 0;
      list.forEach(function (e, i) {
        var s = shots && shots[i], d = dims && dims.get(e.file); n++;
        if ((s && s.l >= 0 && s.l < 60) || (d && Math.min(d[0], d[1]) < GOOD_SIDE) || e.file.size < 60 * 1024) poor++;
      });
      if (n && poor / n >= 0.6) r.push('mostly dark/low-res photos (' + poor + '/' + n + ', local check)');
      return { low: r.length > 0, premium: false, reasons: r, scores: '', model: '', unavailable: why || 'unavailable' };
    }
    return shotsP.then(function (shots) {
      var imgs = (shots || []).map(function (s) { return s && s.d; });
      if (!imgs.filter(Boolean).length) return local(shots, 'no readable photos');
      // keep photo numbers aligned with the email: an unreadable photo is skipped and its number noted
      var idx = [], send = [];
      imgs.forEach(function (d, i) { if (d && d.length <= 150000) { idx.push(i + 1); send.push(d); } });
      var ctl = typeof AbortController === 'function' ? new AbortController() : null, t;
      var call = fetch(QUALITY_URL, { method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' }, signal: ctl ? ctl.signal : undefined,
        body: JSON.stringify({ images: send, vitals: { height_cm: D.height_cm, bust: D.bust, waist: D.waist, hips: D.hips } }) })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          if (!(j && j.ok && Array.isArray(j.photos))) return local(shots, j && j.error || 'bad answer');
          var renum = function (txt) { return String(txt).replace(/photo ([\d, ()%]+)/g, function (m, g) { return 'photo ' + g.replace(/\d+(?![\d%])/g, function (k) { return idx[+k - 1] || k; }); }); };
          var r = (j.reasons || []).filter(function (x) { return !/vitals/.test(x); }).map(renum);
          if (vp.length) r.push('implausible vitals: ' + vp.join(', '));
          var scores = j.photos.map(function (p) { return (idx[p.n - 1] || p.n) + ':' + Math.round((+p.ai || 0) * 100); }).join(' ');
          var aiHit = j.photos.some(function (p) { return +p.ai >= QUALITY_AI; });
          return { low: r.length > 0, premium: !r.length && !!j.premium, reasons: r, scores: scores, aiHit: aiHit, model: j.model || '', score: j.score, unavailable: '' };
        }, function () { return local(shots, 'unreachable'); });
      return Promise.race([call, new Promise(function (res) { t = setTimeout(function () { if (ctl) ctl.abort(); res(local(shots, 'timeout')); }, QUALITY_TIMEOUT); })])
        .then(function (r) { clearTimeout(t); return r; }, function () { clearTimeout(t); return local(shots, 'error'); });
    }).then(null, function () { return local(null, 'error'); });
  }
  function designName(D) { try { var g = window.YKSPortfolio.design(pdfData(D)); return [g.themeName, g.cover, g.profile, g.back].join(' \u00b7 '); } catch (e) { return ''; } }
  function portfolioLib() {
    return window.YKSPortfolio ? Promise.resolve() : new Promise(function (res, rej) {
      var s = document.createElement('script'); s.src = PORTFOLIO_JS; s.onload = res; s.onerror = rej; document.head.appendChild(s);
    });
  }
  // the applicant's YKS portfolio PDF as base64; null on any failure or after 75 s, never throws.
  // A book over budget is rebuilt once a little lighter (still full-page sharp).
  function builtPortfolio(D) {
    // hard stop: a likely man must never reach html2canvas / jsPDF / the upload
    if (D.male || D.lowQ) return Promise.resolve(null);
    function one(q) { return window.YKSPortfolio.blob(pdfData(D, q)).then(function (blob) { return b64(blob); }); }
    var work = portfolioLib().then(function () { return one(0); })
      .then(function (d) { return d.length > PDF_BUDGET ? one(0.8).then(function (d2) { return d2.length < d.length ? d2 : d; }, function () { return d; }) : d; })
      .then(function (d) { return { name: (D.name.replace(/[^A-Za-z0-9]+/g, '-') || 'YKS') + '-YKS-portfolio.pdf', mime: 'application/pdf', data: d }; }, function () { return null; });
    return Promise.race([work, new Promise(function (res) { setTimeout(function () { res(null); }, 75000); })]);
  }
  function vitals(D) { return { height: D.height_full, heightShort: D.height_short, bust: D.bust, waist: D.waist, hips: D.hips, shoe: D.shoe, hair: D.hair, eyes: D.eyes }; }
  function source() { try { var v = JSON.parse(localStorage.getItem('yks_src_v1') || 'null'); return v && v.src ? v.src + (v.camp ? ' · ' + v.camp : '') : 'Direct'; } catch (e) { return 'Direct'; } }

  /* ── keep everything she typed (and her photos) on this phone until a send succeeds ──
     Text → localStorage, photos → IndexedDB. Both best-effort: a browser that refuses
     storage (private mode, some in-app browsers) just doesn't get the restore. */
  var DRAFT_KEY = 'yks_apply_draft_v1', SKIP = { website: 1, botcheck: 1, height: 1 }, restoring = false, currentStep = 1, restoredDraft = false;
  function draftFields() { return [].filter.call(form.elements, function (el) { return el.name && !SKIP[el.name] && el.type !== 'file' && el.type !== 'submit' && el.type !== 'button'; }); }
  var saveT;
  function saveDraft() {
    if (restoring) return;
    clearTimeout(saveT);
    saveT = setTimeout(function () {
      try {
        var v = {}; draftFields().forEach(function (el) { if (el.value) v[el.name] = el.value; });
        localStorage.setItem(DRAFT_KEY, JSON.stringify({ v: v, hMode: hMode, t0: T0, at: Date.now(), step: currentStep || 1 }));
      } catch (e) {}
    }, 300);
  }
  function clearDraft() {
    try { localStorage.removeItem(DRAFT_KEY); localStorage.removeItem('yks_apply_followed'); } catch (e) {}
    idb(function (st) { st.delete('set'); }, 'readwrite');
  }
  function restoreDraft() {
    var d; try { d = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null'); } catch (e) { d = null; }
    if (!d || !d.v || Date.now() - (d.at || 0) > 30 * 864e5) return;
    restoring = true;
    try {
      ['live_country', 'home_country'].forEach(function (n) { if (d.v[n] && form[n]) { form[n].value = d.v[n]; geoSync(n.split('_')[0]); } });
      if (d.hMode === 'cm') { var cmBtn = document.querySelector('.ta-unit[data-unit=cm]'); if (cmBtn) cmBtn.click(); }
      draftFields().forEach(function (el) { if (d.v[el.name] != null && el.name.slice(-8) !== '_country') { el.value = d.v[el.name]; } });
      syncHeight();
      if (form.about) form.about.dispatchEvent(new Event('input'));
      if (d.t0 && d.t0 < T0) T0 = d.t0;   // her time on the form counts from the first visit
      if (typeof fillDobFromValue === 'function') fillDobFromValue(form.dob && form.dob.value);
      currentStep = d.step >= 1 && d.step <= 3 ? d.step : 1;
      restoredDraft = true;
    } catch (e) {}
    restoring = false;
  }
  form.addEventListener('input', saveDraft);
  form.addEventListener('change', saveDraft);
  [].forEach.call(document.querySelectorAll('.ta-unit'), function (b) { b.addEventListener('click', saveDraft); });
  restoreDraft();

  function idb(fn, mode) {
    try {
      if (!window.indexedDB) return;
      var rq = indexedDB.open('yks_apply', 1);
      rq.onupgradeneeded = function () { rq.result.createObjectStore('photos'); };
      rq.onsuccess = function () {
        try { var db = rq.result, tx = db.transaction('photos', mode || 'readonly'); fn(tx.objectStore('photos')); tx.oncomplete = tx.onerror = tx.onabort = function () { db.close(); }; } catch (e) {}
      };
      rq.onerror = function () {};
    } catch (e) {}
  }
  var photosRestored = false, keepT;
  function keepPhotos() {
    if (!photosRestored) return;   // don't overwrite the saved set before it has been read back
    clearTimeout(keepT);
    keepT = setTimeout(function () {
      var list = SLOTS.filter(function (x) { return slotState[x.k]; }).map(function (x) { var e = slotState[x.k]; return { k: x.k, b: e.file, n: e.file.name || 'photo.jpg', t: e.file.type || '' }; })
        .concat(extras.map(function (e) { return { k: 'extra', b: e.file, n: e.file.name || 'photo.jpg', t: e.file.type || '' }; }));
      idb(function (st) { st.put(list, 'set'); }, 'readwrite');
    }, 400);
  }
  (function restorePhotos() {
    var done = false, finish = function () { if (done) return; done = true; photosRestored = true; renderSlots(); };
    setTimeout(finish, 4000);   // storage that never answers must not freeze the photo slots
    idb(function (st) {
      var g = st.get('set');
      g.onsuccess = function () {
        var list = Array.isArray(g.result) ? g.result : [];
        if (!list.length || done) return finish();
        list.reduce(function (p, it) {
          return p.then(function () {
            if (!it || !it.b || done) return;
            var f = asFile(it.b, it.n, it.t || it.b.type || 'image/jpeg');
            return check(f).then(function (r) {
              if (!r.ok) return;
              if (it.k === 'extra') { if (extras.length < MAX_EXTRA) { r.e.cap = 'Extra ' + (extras.length + 1); extras.push(r.e); } }
              else if (!slotState[it.k]) { var s = SLOTS.filter(function (x) { return x.k === it.k; })[0]; if (s) { r.e.cap = s.label; slotState[it.k] = r.e; } }
            }, function () {});
          });
        }, Promise.resolve()).then(finish, finish);
      };
      g.onerror = finish;
    });
    if (!window.indexedDB) finish();
  })();

  /* ── when the send can't go through: a WhatsApp fallback (number built here, never shown) ── */
  function hideFallback() { var f = $('#taFail'); if (f) f.hidden = true; }
  function showFallback(D, text) {
    var box = $('#taFail');
    if (!box) {
      box = document.createElement('div'); box.id = 'taFail'; box.className = 'ta-fail';
      box.innerHTML = '<p class="ta-fail-msg"></p><a class="ta-wa" target="_blank" rel="noopener" data-no-gate><span>Send me a WhatsApp instead</span></a>';
      statusEl.parentNode.insertBefore(box, statusEl.nextSibling);
    }
    box.querySelector('.ta-fail-msg').textContent = text;
    var msg = 'Hi Yedukrishna, I tried to apply to YKS Talents on your website but the form wouldn\u2019t send.' +
      '\nName: ' + (D.name || '') + '\nInstagram: ' + (D.handle ? 'https://instagram.com/' + D.handle : '') + '\nCity: ' + (D.city || '') +
      '\nI can send my photos here.';
    box.querySelector('a').href = 'https://wa.me/' + waNumber() + '?text=' + encodeURIComponent(msg);
    box.querySelector('a').style.display = D.male ? 'none' : '';
    box.hidden = false;
    if (box.scrollIntoView) statusEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  var LABELS = { name: 'Full name', phone: 'Phone', email: 'Email', instagram: 'Instagram', category: 'Category', gender: 'Gender', dob: 'Date of birth',
    live_country: 'Country you live in', live_state: 'State you live in', city: 'Town / city', home_country: 'Home country', home_state: 'Home state',
    education: 'Highest education', course: 'Course / field', training: 'Extra training', height: 'Height', bust: 'Bust', waist: 'Waist', hips: 'Hips', about: 'About me' };
  // the script's own checks, mapped back to the field she has to fix
  var SERVER_FIELD = { bad_email: 'email', bad_phone: 'phone', bad_instagram: 'instagram', bad_age: 'dob', bad_height: 'height', bad_bust: 'bust', bad_waist: 'waist',
    bad_hips: 'hips', bad_about: 'about', bad_education: 'education', photos: 'photos', duplicate: 'photos' };
  function goTo(el) {
    var box = el === slotBox ? fieldBox(slotBox) : fieldBox(el);
    if (box.scrollIntoView) box.scrollIntoView({ behavior: 'smooth', block: 'center' });
    var f = el === slotBox ? null : focusFor(el);
    if (f && f.focus) try { f.focus({ preventScroll: true }); } catch (e) { f.focus(); }
  }

  /* ── owner-requested block of ONE repeat applicant (Dec 2026) ──
     Only this person is stopped; every other applicant keeps the never-block behaviour.
     Keys are SHA-256 hashes (same list as the YKS worker's /blockcheck), never the raw details; the name is never a key.
     The worker is asked first (≤4 s); on any error or timeout the local hashed check decides. A blocked try shows the
     usual friendly close without the WhatsApp step, and nothing is sent to Apps Script, Drive or the engine. */
  var BLOCK_URL = 'https://yks-chat.ysuresh634.workers.dev/blockcheck', BLOCK_TIMEOUT = 4000;
  var BLOCK_HASHES = [
    'd35b1d93f4f250063afbe4b8e6265128ba75791d2995af4c808f9caa1babfd89',
    'cc9a8d407ef14d31c28106ae6df32f7166890a4f57f8d6b2a8e35acf683d067b',
    'dcaa5798fac36470325d93608f83a257d2ac1a4557d85ff73a4bfe096ceb52f3'
  ];
  function blockNormEmail(v) {
    var e = String(v || '').trim().toLowerCase(), at = e.lastIndexOf('@');
    if (at < 1) return e;
    var local = e.slice(0, at), dom = e.slice(at + 1);
    if (dom === 'gmail.com' || dom === 'googlemail.com') { local = local.split('+')[0].replace(/\./g, ''); dom = 'gmail.com'; }
    return local + '@' + dom;
  }
  function blockNormPhone(v) { var d = String(v || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : d; }
  function blockNormIg(v) {
    var h = String(v || '').trim().toLowerCase(), m = /instagram\.com\/([^/?#\s]*)/.exec(h);
    if (m) h = m[1];
    return h.replace(/^@+/, '').replace(/\/+$/, '');
  }
  // SHA-256 in plain JS, used when crypto.subtle is missing (e.g. a non-secure context)
  function blockShaJs(str) {
    var K = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
    var H = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
    var bytes = [], i, enc = unescape(encodeURIComponent(str));
    for (i = 0; i < enc.length; i++) bytes.push(enc.charCodeAt(i));
    var bitLen = bytes.length * 8;
    bytes.push(0x80); while (bytes.length % 64 !== 56) bytes.push(0);
    for (i = 7; i >= 0; i--) bytes.push(Math.floor(bitLen / Math.pow(2, i * 8)) & 255);
    var rr = function (x, n) { return (x >>> n) | (x << (32 - n)); };
    for (var c = 0; c < bytes.length; c += 64) {
      var W = [], t;
      for (t = 0; t < 16; t++) W[t] = (bytes[c + t * 4] << 24) | (bytes[c + t * 4 + 1] << 16) | (bytes[c + t * 4 + 2] << 8) | bytes[c + t * 4 + 3];
      for (t = 16; t < 64; t++) {
        var s0 = rr(W[t - 15], 7) ^ rr(W[t - 15], 18) ^ (W[t - 15] >>> 3), s1 = rr(W[t - 2], 17) ^ rr(W[t - 2], 19) ^ (W[t - 2] >>> 10);
        W[t] = (W[t - 16] + s0 + W[t - 7] + s1) | 0;
      }
      var a = H[0], b = H[1], cc = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (t = 0; t < 64; t++) {
        var S1 = rr(e, 6) ^ rr(e, 11) ^ rr(e, 25), ch = (e & f) ^ (~e & g), T1 = (h + S1 + ch + K[t] + W[t]) | 0;
        var S0 = rr(a, 2) ^ rr(a, 13) ^ rr(a, 22), mj = (a & b) ^ (a & cc) ^ (b & cc), T2 = (S0 + mj) | 0;
        h = g; g = f; f = e; e = (d + T1) | 0; d = cc; cc = b; b = a; a = (T1 + T2) | 0;
      }
      H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + cc) | 0; H[3] = (H[3] + d) | 0;
      H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
    }
    return H.map(function (x) { return ('00000000' + (x >>> 0).toString(16)).slice(-8); }).join('');
  }
  function blockSha(s) {
    try {
      if (window.crypto && crypto.subtle && typeof TextEncoder === 'function') {
        return crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)).then(function (buf) {
          return [].map.call(new Uint8Array(buf), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
        }, function () { return blockShaJs(s); });
      }
    } catch (e) {}
    return Promise.resolve(blockShaJs(s));
  }
  function blockLocal(D) {
    var keys = ['email:' + blockNormEmail(D.email), 'phone:' + blockNormPhone(D.phone), 'ig:' + blockNormIg(D.handle || '')];
    return Promise.all(keys.map(blockSha)).then(function (hs) {
      return hs.some(function (h) { return BLOCK_HASHES.indexOf(h) >= 0; });
    }, function () { return false; });
  }
  function isBlockedApplicant(D) {
    return blockLocal(D).then(function (local) {
      if (local) return true;   // backup: blocked even if the worker is down or says otherwise
      var ctl = typeof AbortController === 'function' ? new AbortController() : null;
      var t = setTimeout(function () { if (ctl) ctl.abort(); }, BLOCK_TIMEOUT);
      var call = fetch(BLOCK_URL, { method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: D.email, phone: D.phone, instagram: D.handle }), signal: ctl ? ctl.signal : undefined })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) { clearTimeout(t); return !!(j && j.ok && j.blocked === true); }, function () { clearTimeout(t); return false; });
      return Promise.race([call, wait(BLOCK_TIMEOUT + 500).then(function () { return false; })]).then(function (x) { return x === true; }, function () { return false; });
    }, function () { return false; });
  }

  /* ── 2 · submit ── */
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    if (busy) return;
    say(''); hideFallback();
    var bad = [];
    Object.keys(CHECKS).forEach(function (n) {
      var el = form[n]; if (!el) return; if (n === 'height') syncHeight();
      var m = CHECKS[n](String(el.value || '').trim());
      if (m) { setErr(el, m); bad.push({ n: n, el: el, m: m }); } else clearErr(el);
    });
    var pp = photoProblem(); photos = ordered();
    if (pp) { setErr(slotBox, pp); bad.push({ n: 'photos', el: slotBox, m: pp }); }
    if (bad.length) {
      // first in page order, named, so she knows exactly where to look
      bad.sort(function (a, b) { return fieldBox(a.el).compareDocumentPosition(fieldBox(b.el)) & 4 ? -1 : 1; });
      var f0 = bad[0], what = f0.n === 'photos' ? 'Photos' : (LABELS[f0.n] || f0.n);
      say('Please fix \u201c' + what + '\u201d: ' + f0.m + (bad.length > 1 ? ' (' + (bad.length - 1) + ' more marked in red below it.)' : ''));
      goTo(f0.el);
      return;
    }
    if (!boardGate()) { say(BLOCKED); return; }   // silent: no upload, no email, no link
    var yrs = age(form.dob.value); if (yrs < 18 || yrs > 34) { say('Sorry, YKS Talents currently accepts talent aged 18\u201334.'); return; }
    // backstops for bots and scripted posts: honeypots must stay empty, and the form can't be instant
    var hpBox = form.querySelector('[name=botcheck]'), hpTxt = form.querySelector('[name=website]');
    if ((hpBox && hpBox.checked) || (hpTxt && hpTxt.value) || Date.now() - T0 < MIN_MS) { say(BLOCKED); return; }

    var D = {
      name: form.name.value.trim().replace(/\s+/g, ' '), phone: form.phone.value.trim(), email: form.email.value.trim(),
      city: form.city.value.trim(), handle: igHandle(form.instagram.value), category: form.category.value,
      dob: form.dob.value, gender: form.gender.value, about: (form.about.value || '').replace(/[ \t]+/g, ' ').trim().slice(0, ABOUT_MAX)
    };
    var GL = geo('live'), GH = geo('home');
    D.age = yrs; D.education = form.education.value; D.course = form.course.value.trim().replace(/\s+/g, ' ').slice(0, 80);
    D.training = (form.training.value || '').trim().replace(/\s+/g, ' ').slice(0, 160); D.edu = eduLine(D.education, D.course);
    D.live_country = GL.country; D.live_state = GL.state; D.home_country = GH.country; D.home_state = GH.state;
    D.based = [D.city].concat(GL.state && GL.state.toLowerCase() !== D.city.toLowerCase() ? [GL.state] : [], GL.country !== 'India' ? [GL.country] : []).join(', ');
    D.home = [GH.state, GH.country].filter(String).join(', ');
    var HL = heightLabel();
    D.height_cm = HL.cm; D.height_short = HL.short; D.height_full = HL.full;
    D.bust = inch(form.bust.value); D.waist = inch(form.waist.value); D.hips = inch(form.hips.value);
    D.shoe = form.shoe.value || ''; D.hair = form.hair.value || ''; D.eyes = form.eyes.value || '';
    // one readable line, so the vitals show in the notification email even before the script reads the new fields
    D.height = [HL.short + ' / ' + HL.cm + ' cm', 'Bust ' + D.bust, 'Waist ' + D.waist, 'Hips ' + D.hips]
      .concat(D.shoe ? ['Shoe ' + D.shoe] : [], D.hair ? ['Hair ' + D.hair] : [], D.eyes ? ['Eyes ' + D.eyes] : []).join(' \u00b7 ').slice(0, 200);
    D.profile = 'https://instagram.com/' + D.handle;
    var secs = Math.round((Date.now() - T0) / 1000), FLAGS = reviewFlags(D, secs);
    if (!followed) FLAGS.push('Follow button not tapped on the form');
    busy = true; sync(); submitBtn.textContent = 'Sending\u2026';
    var refollow = $('#taRefollow'); if (refollow) refollow.hidden = true;
    // the follow check and the bio run alongside the photo prep; neither can block or delay the send past ~5 s
    var followVerified = '';
    var followP = followCheck(D.handle).then(function (f) {
      // never block: the follower list check gives false "no" results (e.g. private accounts, handle
      // typos, Instagram limits), so a "no" is only a review flag for Yedukrishna, never a stop.
      if (f === true) followVerified = 'yes';
      else if (f === false) { followVerified = 'no'; FLAGS.push('Follow not confirmed by check'); }
      else FLAGS.push('Follow check unavailable');
    }, function () { FLAGS.push('Follow check unavailable'); });
    var bioP = polishBio(D);
    // gender check: from the original files at once; if this browser can't decode them (HEIC), from the
    // phone-prepared JPEGs once they exist. Capped, never rejects.
    var nameMale = maleNameHit(D.name, 0), prepDone, prepReady = new Promise(function (res) { prepDone = res; });
    var genderP = genderPhotos(false).then(function (im) { return im.length ? im : prepReady.then(function () { return genderPhotos(true); }); })
      .then(function (im) { return askGender(D, im); }, function () { return null; });
    var list0 = entries().slice();
    var qualityP = askQuality(D, list0, qualityShots(list0, prepReady));
    var qualityCapped = function () { return Promise.race([qualityP, wait(QUALITY_TIMEOUT + 9000).then(function () { return null; })]).then(null, function () { return null; }); };
    var genderCapped = function () { return Promise.race([genderP, wait(GENDER_TIMEOUT + 1500).then(function () { return null; })]).then(null, function () { return null; }); };
    var list = entries(), KEYS = SLOTS.map(function (x) { return x.k; });
    function fail(msg, opts) {
      busy = false; sync(); submitBtn.textContent = SUBMIT_LABEL;
      say(msg);
      if (opts && opts.field) { var el = opts.field === 'photos' ? slotBox : form[opts.field]; if (el) { setErr(el, opts.fieldMsg || msg); goTo(el); } }
      if (!opts || opts.fallback !== false) showFallback(D, opts && opts.fallbackText || 'If it keeps failing, send me a WhatsApp instead and I\u2019ll take your application there. Everything you typed is saved on this phone.');
      else if (statusEl.scrollIntoView && !(opts && opts.field)) statusEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    // one photo at a time (12 full-size decodes at once can run a phone out of memory); a set that's
    // over the upload budget is re-encoded one step smaller until it fits. A photo that can't be
    // prepared: an extra is left out (and she's told), a required one is named so she can swap it.
    function prepAll(step) {
      var st = PREP_STEPS[step], done = 0, out = [], skipped = [], broken = [];
      say('Preparing your photos\u2026 0 / ' + list.length);
      return list.reduce(function (p, en, i) {
        return p.then(function () {
          return prep(en.file, st[0], st[1]).then(null, function () { return null; }).then(function (r) {
            done++; say('Preparing your photos\u2026 ' + done + ' / ' + list.length);
            var key = KEYS.filter(function (k) { return slotState[k] === en; })[0] || 'extra';
            if (!r) { (key === 'extra' ? skipped : broken).push(en.cap); return; }
            if (r.blob && !en._prep) en._prep = r.blob;
            out.push({ slot: key, label: en.cap, name: ('0' + (out.length + 1)).slice(-2) + '-' + en.cap.replace(/[^A-Za-z0-9]+/g, '-') + '.' + r.ext, mime: r.mime, data: r.data });
          });
        });
      }, Promise.resolve()).then(function () {
        if (broken.length) return { broken: broken };
        var size = out.reduce(function (a, x) { return a + x.data.length; }, 0);
        if (size > PHOTO_BUDGET && step < PREP_STEPS.length - 1) return prepAll(step + 1);
        // still too big at the smallest size (photos the phone couldn't shrink): drop extras from the end
        while (size > PHOTO_BUDGET && out.length > MIN_PHOTOS && out[out.length - 1].slot === 'extra') { var x = out.pop(); size -= x.data.length; skipped.push(x.label); }
        return { photos: out, skipped: skipped };
      });
    }
    var blockedP = isBlockedApplicant(D);
    blockedP
      .then(function (hit) {
        if (!hit) return prepAll(list.length > 8 ? 1 : 0);
        // blocked person: the same friendly close others see after a low-quality/male set, no WhatsApp step, nothing sent
        try { clearDraft(); } catch (er) {}
        success({ male: true }, Promise.resolve(''));
        return null;
      })
      .then(function (P) {
        if (!P) return;
        if (P.broken) { prepDone(); var e1 = new Error('broken'); e1.broken = P.broken; throw e1; }
        if (P.skipped.length) FLAGS.push(P.skipped.length + ' extra photo(s) left out on her phone: ' + P.skipped.join(', '));
        prepDone();
        say('Finishing your application\u2026');
        // verdict first: the portfolio library is not even loaded until we know this is not a likely man
        return Promise.all([bioP, followP, genderCapped(), qualityCapped()]).then(function (r) {
          var b = r[0] || {}, ai = r[2] || null, Q = r[3] || { low: vitalsProblems(D).length > 0, reasons: vitalsProblems(D).length ? ['implausible vitals: ' + vitalsProblems(D).join(', ')] : [], unavailable: 'timeout' };
          D.bio = b.about || ''; D.quote = b.quote || ''; D.bio_source = b.source || 'own words';
          D.male = maleVerdict(ai, nameMale);
          D.aiPhotos = aiPhotosLikely(ai) || Q.aiHit ? 'likely' : '';
          // review flags only: never shown to the applicant, never block the send
          if (aiPhotosLikely(ai) && !Q.aiHit) FLAGS.unshift(aiPhotosFlag(ai));
          if (aiPhotosLikely(ai) && !Q.low) Q = { low: true, reasons: ['stock/AI: close-ups (' + Math.round(ai.ai_generated * 100) + '%)'], scores: Q.scores, model: Q.model, unavailable: Q.unavailable };
          D.lowQ = !!Q.low; D.premium = !!Q.premium && !D.lowQ;
          D.qualityNote = (Q.unavailable ? 'Quality check unavailable (' + Q.unavailable + ')' : 'Quality check ' + (Q.model || 'ok')) + (Q.scores ? '; AI/stock % per photo: ' + Q.scores : '');
          FLAGS.push(D.qualityNote);
          if (D.lowQ) {   // the intake script keeps ~200 chars of flags: this one goes first and stays short
            var lq = Q.reasons.join('; ').replace(/implausible vitals/g, 'vitals').replace(/mostly dark\/blurry selfies/g, 'dark/blurry selfies').replace(/mostly dark\/low-res photos/g, 'dark/low-res photos');
            FLAGS.unshift('[Low quality] ' + (lq.length > 170 ? lq.slice(0, 168) + '\u2026' : lq) + ' \u2192 no PDF/WA');
          }
          else if (D.premium) FLAGS.unshift('[Premium] strong professional set' + (Q.score != null ? ' (' + Math.round(Q.score * 100) + '%)' : ''));
          else if (Q.unavailable) { /* already noted */ }
          // positive review tag for the notification email: a woman on the photo check, a readable quality check,
          // no AI/stock hit and no low-resolution photo. Review-only: never shown to the applicant, never blocks.
          D.strong = !D.male && !D.lowQ && D.aiPhotos !== 'likely' && !Q.unavailable && !!ai && ai.gender === 'female' && ai.photos > 0 &&
            !FLAGS.some(function (f) { return /low resolution/i.test(f); });
          // a likely man: flagged first in the email; the portfolio is never rendered or uploaded
          if (D.male) { FLAGS.unshift(maleFlag(ai, nameMale)); return { photos: P.photos, pdf: null, skipped: P.skipped, pdfSkipped: 'likely male' }; }
          if (D.lowQ) return { photos: P.photos, pdf: null, skipped: P.skipped, pdfSkipped: 'low quality' };
          say('Preparing your portfolio\u2026');
          return builtPortfolio(D).then(function (pdf) {
            if (!pdf) FLAGS.push('Portfolio PDF not built on the applicant\u2019s phone');
            return { photos: P.photos, pdf: pdf, skipped: P.skipped, pdfSkipped: pdf ? '' : 'build failed' };
          });
        });
      })
      .then(function (up) {
        if (!up) return { dropped: true };
        if (up.skipped.length) say(up.skipped.length + ' extra photo' + (up.skipped.length > 1 ? 's' : '') + ' couldn\u2019t be read on this phone, so ' + (up.skipped.length > 1 ? 'they were' : 'it was') + ' left out. Sending the rest\u2026');
        else say('Sending your application\u2026 this can take a minute or two, keep this page open.');
        var hp = form.querySelector('[name=website]');
        var design = D.male || D.lowQ ? '' : designName(D);
        function bodyFor(ph, pdf, pdfSkip) { return JSON.stringify({
          fields: {
            name: D.name, phone: D.phone, email: D.email, city: D.city, instagram: D.handle, category: D.category,
            dob: D.dob, height: D.height, gender: D.gender, about: D.about,
            about_polished: D.bio || '', bio_source: D.bio_source || '', pull_quote: D.quote || '', age: String(D.age),
            education: D.education, course: D.course, training: D.training,
            current_country: D.live_country, current_state: D.live_state, current_city: D.city, based_in: D.based,
            home_country: D.home_country, home_state: D.home_state,
            height_cm: String(D.height_cm), height_ft_in: D.height_short, bust: D.bust, waist: D.waist, hips: D.hips, shoe: D.shoe, hair: D.hair, eyes: D.eyes,
            follow_verified: followVerified || '', flags: FLAGS.join('; '), source: source(), seconds_on_form: secs,
            app_id: APP_ID, portfolio_design: design, pdfSkipped: pdfSkip || '', aiPhotos: D.aiPhotos || '',
            looksStrong: D.strong ? 'yes' : '', likelyMale: D.male ? 'yes' : '',
            quality: D.lowQ ? 'low' : D.premium ? 'premium' : 'ok', quality_note: D.qualityNote || '',
            website: hp ? hp.value : '', botcheck: ''
          },
          photos: ph, pdf: pdf
        }); }
        var body = bodyFor(up.photos, up.pdf, up.pdfSkipped);
        // never risk the whole application on the PDF: past the cap it goes without (the photos still go through)
        if (body.length > BODY_CAP && up.pdf) { FLAGS.push('PDF left out of the upload (size)'); body = bodyFor(up.photos, null, 'size'); }
        var trimmed = false;
        function note(t) { say(t); }
        return postWithRetry(body, note).then(function (j) {
          // an older script that still takes fewer photos: resend once with the 5 required + the first extras
          // (the PDF already shows every photo). Nothing was saved by the rejected try.
          var m = j && !j.ok && j.error === 'photos' && /At most (\d+)/.exec(j.message || '');
          if (m && !trimmed && +m[1] >= MIN_PHOTOS && +m[1] < up.photos.length) {
            trimmed = true; body = bodyFor(up.photos.slice(0, +m[1]), up.pdf, up.pdfSkipped);
            if (body.length > BODY_CAP && up.pdf) body = bodyFor(up.photos.slice(0, +m[1]), null, 'size');
            return postWithRetry(body, note);
          }
          return j;
        }, function (er) {
          // every try failed without a readable answer: send it once blind, then offer WhatsApp
          var e2 = new Error('network'); e2.cause = er; e2.body = body;
          throw e2;
        });
      })
      .then(function (j) {
        if (j && j.dropped) return;   // blocked applicant: already shown the close, nothing was sent
        if (!j || !j.ok) {
          if (j && j.error === 'blocked') { busy = false; sync(); submitBtn.textContent = SUBMIT_LABEL; say(BLOCKED); return; }
          var e = new Error('rejected'); e.msg = j && j.message; e.code = j && j.error; throw e;
        }
        clearDraft();
        var direct = (j.photos || []).map(function (p) { return { url: p.url, cat: p.slot || 'extra' }; }).filter(function (p) { return p.url; });
        try {
          fetch(ENGINE_URL + '/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
            name: D.name, contact: D.phone, email: D.email, category: D.category, city: D.based, socials: '@' + D.handle,
            age: D.age, education: D.education, course: D.course, training: D.training, home: D.home, about_polished: D.bio || '',
            instagram_profile: D.profile, about: D.about, stat_height: D.height_full, stat_bust: D.bust, stat_waist: D.waist, stat_hips: D.hips,
            stat_shoe: D.shoe, stat_hair: D.hair, stat_eyes: D.eyes, dob: D.dob, gender: D.gender,
            photos: direct, cover_url: direct[0] ? direct[0].url : '', portfolio_seed: APP_ID
          }) }).catch(function () {});
        } catch (er) {}
        try { if (window.gtag) gtag('event', 'talent_apply'); } catch (er) {}
        D.followed = followed || followVerified === 'yes';
        success(D, Promise.resolve(j.pdfUrl || ''));
      })
      .catch(function (er) {
        er = er || {};
        if (er.broken) {
          return fail('This phone couldn\u2019t read your ' + er.broken.map(function (c) { return '\u201c' + c + '\u201d'; }).join(', ') + ' photo. Remove it (\u00d7), add another photo or a screenshot of it, and tap Submit again.',
            { field: 'photos', fallback: false });
        }
        if (er.code || er.msg) {   // the script answered with a reason: point at the field
          var fld = SERVER_FIELD[er.code];
          var txt = er.msg ? 'That didn\u2019t go through: ' + er.msg : 'That didn\u2019t go through.';
          return fail(txt, { field: fld, fieldMsg: er.msg, fallback: !fld });
        }
        if (er.body) {
          say('Still trying\u2026');
          return postBlind(er.body).then(function (left) {
            fail(left
              ? 'I couldn\u2019t confirm your application arrived. Tap Submit to try again (it won\u2019t be sent twice), or send me a WhatsApp so I can check.'
              : 'Your application didn\u2019t send \u2014 nothing was lost, everything you added is still here. Check your connection and tap Submit again.');
          });
        }
        fail('Something went wrong on this phone \u2014 nothing was lost, everything you added is still here. Tap Submit to try again.');
      })
      .catch(function () {   // absolute backstop: the button must never stay stuck on "Sending…"
        busy = false; sync(); submitBtn.textContent = SUBMIT_LABEL;
      });
  });

  /* ── 3 · last step (built only here) ── */
  function waNumber() {
    var tz = ''; try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) {}
    var IN = ['91', '97466', '79720'], AE = ['971', '50195', '5122'];   // same rule as geo-wa.js / chat.js
    return (/Kolkata|Calcutta|Colombo|Kathmandu|Dhaka/i.test(tz) ? IN : AE).join('');
  }
  // pdfReady resolves with the Drive portfolio link ('' if the build/upload failed);
  // the WhatsApp button stays in its waiting state until it settles
  function success(D, pdfReady) {
    form.hidden = true; say('');
    var box = $('#taDone'); box.hidden = false;
    if (D.male || D.lowQ) {   // neutral close: no WhatsApp step, no portfolio (and no wording about why)
      var lead = $('#taDoneLead'); if (lead) lead.textContent = 'Thank you. I\u2019ll review your application and get in touch if there\u2019s a fit.';
      var slot = $('#taWaSlot'); if (slot) { slot.hidden = true; slot.style.display = 'none'; }
      var dlb = box.querySelector('.ta-dlbox'); if (dlb) { dlb.hidden = true; dlb.style.display = 'none'; }
      box.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    // the portfolio PDF goes only to the owner's email/Drive; applicants never get a link or download
    var a = document.createElement('a');
    a.className = 'ta-wa'; a.id = 'taWa'; a.target = '_blank'; a.rel = 'noopener';
    var msg = 'Hi Yedukrishna, I\u2019ve applied to YKS Talents' + (D.followed ? ' and followed @yks_photoworks' : '') + '.\nName: ' + D.name +
      '\nInstagram: https://instagram.com/' + D.handle + '\nCity: ' + D.city;
    a.href = 'https://wa.me/' + waNumber() + '?text=' + encodeURIComponent(msg);
    a.innerHTML = '<span>Send me a WhatsApp</span>';
    $('#taWaSlot').appendChild(a);
        box.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  /* ── date of birth as day / month / year (avoids the mm/dd/yyyy phone picker) ── */
  function pad2(n) { n = +n; return (n < 10 ? '0' : '') + n; }
  function fillDobFromValue(v) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v || ''), day = form.dob_day, mo = form.dob_month, yr = form.dob_year;
    if (!m || !day) return;
    yr.value = String(+m[1]); mo.value = String(+m[2]); day.value = String(+m[3]);
  }
  (function setupDob() {
    var day = form.dob_day, mo = form.dob_month, yr = form.dob_year, hid = form.dob;
    if (!day || !mo || !yr || !hid) return;
    var now = new Date().getFullYear(), i, o;
    if (day.options.length < 5) {
      for (i = 1; i <= 31; i++) { o = document.createElement('option'); o.value = String(i); o.textContent = String(i); day.appendChild(o); }
    }
    if (yr.options.length < 5) {
      for (i = now - 17; i >= now - 35; i--) { o = document.createElement('option'); o.value = String(i); o.textContent = String(i); yr.appendChild(o); }
    }
    function isReal(y, m, d) {
      var dt = new Date(y + '-' + pad2(m) + '-' + pad2(d) + 'T00:00:00');
      return !isNaN(dt.getTime()) && dt.getFullYear() === +y && dt.getMonth() + 1 === +m && dt.getDate() === +d;
    }
    function syncDob() {
      if (day.value && mo.value && yr.value) {
        if (!isReal(yr.value, mo.value, day.value)) { hid.value = ''; setErr(hid, 'Check that date \u2014 that day isn\u2019t in the month.'); return; }
        hid.value = yr.value + '-' + pad2(mo.value) + '-' + pad2(day.value);
      } else hid.value = '';
    }
    [day, mo, yr].forEach(function (el) {
      el.addEventListener('change', function () {
        syncDob();
        if (hid.value) { var err = CHECKS.dob(hid.value); err ? setErr(hid, err) : clearErr(hid); }
        else if (day.value && mo.value && yr.value) { /* invalid date already flagged */ }
        else clearErr(hid);
      });
    });
    fillDobFromValue(hid.value);
  })();

  /* ── 3 short steps: only the current group is on screen ── */
  var STEP_LABELS = { 1: 'About you', 2: 'Location & vitals', 3: 'Photos & a few words' };
  var STEP_FIELDS = {
    1: ['name', 'phone', 'email', 'instagram', 'category', 'dob'],
    2: ['live_country', 'live_state', 'city', 'home_country', 'home_state', 'education', 'course', 'height', 'bust', 'waist', 'hips'],
    3: ['about']
  };
  function showStep(n) {
    n = +n; if (n < 1 || n > 3) n = 1;
    currentStep = n;
    [].forEach.call(document.querySelectorAll('.ta-step'), function (s) { s.hidden = +s.getAttribute('data-step') !== n; });
    var prog = $('#taProgress'), fill = $('#taProgFill'), text = $('#taProgText');
    if (prog) prog.hidden = false;
    if (fill) fill.style.width = Math.round((n / 3) * 100) + '%';
    if (text) text.textContent = 'Step ' + n + ' of 3 \u00b7 ' + STEP_LABELS[n];
    var note = $('#taDraftNote');
    if (note && restoredDraft && n === 1) { note.hidden = false; restoredDraft = false; }
    else if (note && n !== 1) note.hidden = true;
    try { var ta = document.querySelector('.ta'); if (ta) { var y = ta.getBoundingClientRect().top + window.scrollY - 8; window.scrollTo(0, Math.max(0, y)); } } catch (e) {}
    saveDraft();
  }
  function stepOk(n) {
    var names = STEP_FIELDS[n] || [], bad = [];
    names.forEach(function (name) {
      if (name === 'height') { var hm = checkHeight(true); if (hm) bad.push({ el: form.height, m: hm }); return; }
      var el = form[name]; if (!el || !CHECKS[name]) return;
      var val = name === 'dob' ? el.value : el.value.trim();
      var m = CHECKS[name](val);
      if (m) { setErr(el, m); bad.push({ el: el, m: m }); } else clearErr(el);
    });
    if (n === 3) {
      var pp = photoProblem();
      if (pp) { setErr(slotBox, pp); bad.push({ el: slotBox, m: pp }); } else clearErr(slotBox);
    }
    if (bad.length) { goTo(bad[0].el); return false; }
    return true;
  }
  form.addEventListener('click', function (ev) {
    var next = ev.target.closest && ev.target.closest('[data-next]');
    var prev = ev.target.closest && ev.target.closest('[data-prev]');
    if (next) { ev.preventDefault(); if (stepOk(+next.getAttribute('data-next') - 1)) showStep(next.getAttribute('data-next')); }
    else if (prev) { ev.preventDefault(); showStep(prev.getAttribute('data-prev')); }
  });
  // Enter in a field should go to the next step, not skip to a hidden submit
  form.addEventListener('keydown', function (ev) {
    if (ev.key !== 'Enter') return;
    if (ev.target && ev.target.tagName === 'TEXTAREA') return;
    if (currentStep < 3) {
      ev.preventDefault();
      var btn = document.querySelector('.ta-step[data-step="' + currentStep + '"] [data-next]');
      if (btn) btn.click();
    }
  });
  showStep(currentStep || 1);
})();
