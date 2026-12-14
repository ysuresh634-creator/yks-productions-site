#!/usr/bin/env python3
"""Build /find-models.html — the client side of YKS Talents.

Replaces casting-india.html (now a redirect stub). Content and FAQ live here
so the visible FAQ and the FAQPage schema can never drift apart. The CITY-LINKS
block is inserted afterwards by tools/link-city-pages.py.

    python3 tools/build-find-models.py && python3 tools/link-city-pages.py
"""
import io, os, re, json, html

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
P = lambda *a: os.path.join(ROOT, *a)
SITE = 'https://yksproductions.com'
URL = f'{SITE}/find-models.html'
ENTITY = re.search(r'<!-- ENTITY:START -->.*?<!-- ENTITY:END -->',
                   io.open(P('models-in-pune.html'), encoding='utf-8').read(), re.S).group(0)
CITIES = [('mumbai', 'Mumbai'), ('delhi', 'Delhi NCR'), ('bangalore', 'Bangalore'),
          ('hyderabad', 'Hyderabad'), ('chennai', 'Chennai'), ('pune', 'Pune'),
          ('kolkata', 'Kolkata'), ('ahmedabad', 'Ahmedabad'), ('jaipur', 'Jaipur'),
          ('chandigarh', 'Chandigarh'), ('dubai', 'Dubai')]

TITLE = 'Find &amp; Book Models, Influencers &amp; Actors in India and Dubai | YKS Talents'
DESC = ('Find and book models, influencers, content creators and actors for ad, fashion and brand shoots '
        'in India and Dubai. Browse curated portfolios or send a free brief.')

FAQ = [
 ('How do I find models for a photoshoot in India?',
  'Browse the portfolios on <a href="/talents.html">YKS Talents</a>, or send a short brief on this page — the look, the city, the dates and what the images are for. I come back with suitable profiles from the platform, usually within a day, and arrange everything with the talent for you. All contact goes through me.'),
 ('How do I book a model for a photoshoot?',
  'Start with a clear brief: the look, the city, the dates, the usage (where and for how long the images will run) and your budget range. Shortlist from portfolios, check availability, agree the fee and usage in writing, and sign a model release before the shoot.'),
 ('How much does it cost to book a model in India?',
  'There isn&rsquo;t one rate. Model fees are agreed per project and depend mostly on usage — how long the images run, where, and on which channels — plus shoot length, travel and any exclusivity. A one-day social content shoot and a long outdoor campaign can use the same face and cost very differently. Browsing YKS Talents and sending a brief are free.'),
 ('Is YKS Talents a model agency?',
  'No. YKS Talents is a free, curated portfolio platform run by one person — me, Yedukrishna Suresh, the photographer and filmmaker behind YKS Productions. Talent join 100% free, with no fees ever, and the platform doesn&rsquo;t offer them jobs; it makes them visible to the brands and clients who come here to find them.'),
 ('Can I contact the talent directly?',
  'No. All contact between clients and talent goes through me, Yedukrishna, from the first enquiry to the shoot day and after. Talent names and contact details are never published or shared. It protects the talent, and it means you have one accountable person handling availability, terms and paperwork.'),
 ('What kind of talent is on YKS Talents?',
  'Models, influencers, content creators and actors aged 18 to 34, based in or regularly working in India or the Middle East — polished, camera-ready faces suited to fashion, beauty, lifestyle, ethnic and bridal, jewellery, ad film and premium brand work. Everyone on the platform is over 18.'),
 ('Which cities can I find models in?',
  'Across India and the Middle East, including Mumbai, Delhi NCR, Bangalore, Hyderabad, Chennai, Pune, Kolkata, Ahmedabad, Jaipur, Chandigarh and Dubai. Each city page explains what clients there tend to look for.'),
 ('Can I find models for an ad film or a brand campaign?',
  'Yes. Talent on YKS Talents are cast for ad films, digital and TV commercials, reels, launch films and brand campaigns as well as stills. Say in the brief whether you need video, spoken lines or language versions, and the profiles I send will reflect it. My guide on <a href="/talents/guides/how-to-cast-models-for-a-brand-shoot.html">how to cast models for a brand shoot</a> covers the whole process.'),
 ('Can I book models in Dubai and the UAE?',
  'Yes. YKS Talents covers Dubai and the wider UAE as well as India. Shooting in the UAE generally involves location permits and talent who are legally able to work there, so share dates and locations early. See <a href="/models-in-dubai.html">models in Dubai</a>.'),
 ('Can I find international or foreign models for a shoot in India?',
  'Say so in the brief. If YKS Talents has a profile that fits the look and is able to work where you are shooting, I send it; if not, I tell you straight rather than pad the shortlist. Foreign nationals need the right visa to do paid work in India, so confirm that before you book anyone. There is more in the <a href="/talents/guides/foreign-models-in-india.html">guide for foreign models in India</a>.'),
 ('Can you shoot it as well?',
  'Yes. If you want the shoot handled too, I direct and photograph it under YKS Productions and quote the production as one clear number. If you already have a photographer, you can still find and book talent here through me without booking me to shoot.'),
 ('What about model releases and usage rights?',
  'Agree them in writing before the shoot: territory, term, channels and any exclusivity, with a signed model release. I arrange the release and usage terms with the talent for every booking, so they&rsquo;re settled before anyone arrives on set.'),
]

def strip(s):
    return re.sub(r'\s+', ' ', html.unescape(re.sub(r'<[^>]+>', ' ', s))).strip()

graph = [
  {'@type': 'WebPage', '@id': URL + '#page', 'url': URL, 'name': TITLE, 'description': DESC,
   'inLanguage': 'en-IN', 'about': {'@id': f'{SITE}/talents.html#yks-talents'},
   'audience': {'@type': 'BusinessAudience', 'audienceType': 'Brands, photographers, stylists and productions looking for models'}},
  {'@type': 'Service', '@id': URL + '#service', 'name': 'Find models for a shoot — YKS Talents',
   'serviceType': 'Model discovery and casting brief',
   'description': 'Clients browse curated YKS Talents portfolios of models, influencers, content creators and actors aged 18–34, or send a free brief and receive suitable profiles. YKS Talents is a free portfolio platform, not an agency.',
   'provider': {'@id': f'{SITE}/talents.html#yks-talents'},
   'areaServed': [{'@type': 'Country', 'name': 'India'}, {'@type': 'Country', 'name': 'United Arab Emirates'}],
   'availableChannel': {'@type': 'ServiceChannel', 'name': 'Brief form', 'serviceUrl': URL + '#brief'},
   'offers': {'@type': 'Offer', 'price': '0', 'priceCurrency': 'INR', 'description': 'Browsing portfolios and sending a brief are free.'}},
  {'@type': 'Organization', '@id': f'{SITE}/talents.html#yks-talents', 'name': 'YKS Talents', 'url': f'{SITE}/talents.html',
   'parentOrganization': {'@id': f'{SITE}/#business'}, 'founder': {'@id': f'{SITE}/#yedukrishna'}},
  {'@type': 'BreadcrumbList', 'itemListElement': [
    {'@type': 'ListItem', 'position': 1, 'name': 'Home', 'item': f'{SITE}/'},
    {'@type': 'ListItem', 'position': 2, 'name': 'YKS Talents', 'item': f'{SITE}/talents.html'},
    {'@type': 'ListItem', 'position': 3, 'name': 'Find models', 'item': URL}]},
  {'@type': 'FAQPage', '@id': URL + '#faq', 'mainEntity': [
    {'@type': 'Question', 'name': q, 'acceptedAnswer': {'@type': 'Answer', 'text': strip(a)}} for q, a in FAQ]},
]
LD = json.dumps({'@context': 'https://schema.org', '@graph': graph}, ensure_ascii=False, indent=2)
faq_html = '\n'.join(f'      <details><summary>{html.escape(q)}</summary><p>{a}</p></details>' for q, a in FAQ)
city_grid = '\n'.join(f'      <a href="/models-in-{s}.html">{n}</a>' for s, n in CITIES)
city_inline = ' · '.join(f'<a href="/models-in-{s}.html">{n}</a>' for s, n in CITIES)

page = f'''<!DOCTYPE html>
<html lang="en-IN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<script async src="https://www.googletagmanager.com/gtag/js?id=G-C57X89TN45"></script>
<script>
  window.dataLayer = window.dataLayer || [];
  function gtag(){{dataLayer.push(arguments);}}
  gtag('js', new Date());
  gtag('config', 'G-C57X89TN45');
</script>
<title>{TITLE}</title>
<meta name="description" content="{DESC}" />
<link rel="canonical" href="{URL}" />
<meta name="robots" content="index, follow, max-image-preview:large" />
<meta name="geo.region" content="IN" />
<meta property="og:type" content="website" />
<meta property="og:site_name" content="YKS Productions" />
<meta property="og:title" content="Find &amp; Book Models and Talent for Your Shoot in India &amp; Dubai — YKS Talents" />
<meta property="og:description" content="Browse curated portfolios of models, influencers, creators and actors across India and Dubai, or send a free brief and get faces matched to your shoot." />
<meta property="og:url" content="{URL}" />
<meta property="og:image" content="{SITE}/assets/og/og-talents.jpg?v=20261214" />
<meta property="og:image:secure_url" content="{SITE}/assets/og/og-talents.jpg?v=20261214" />
<meta property="og:image:type" content="image/jpeg" />
<meta property="og:image:width" content="1200" />
<meta property="og:image:height" content="630" />
<meta property="og:image:alt" content="YKS Talents — find models for your shoot in India and the Middle East" />
<meta property="og:locale" content="en_IN" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="Find &amp; Book Models and Talent for Your Shoot in India &amp; Dubai — YKS Talents" />
<meta name="twitter:description" content="Curated portfolios of models, influencers, creators and actors across India and Dubai. Free to browse, free to brief." />
<meta name="twitter:image" content="{SITE}/assets/og/og-talents.jpg?v=20261214" />
<link rel="icon" href="/favicon.ico" sizes="any" />
<link rel="icon" type="image/png" sizes="48x48" href="/assets/favicon-48.png" />
<link rel="apple-touch-icon" href="/assets/favicon-192.png" />
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,400;0,500;0,600;1,400;1,500;1,600&family=Inter:wght@300;400;500;600&family=Space+Grotesk:wght@300;400;500&display=swap" rel="stylesheet" />
<link rel="stylesheet" href="/css/landing.css?v=26" />
<style>
.l-crumbs{{font-family:var(--mono);font-size:11px;letter-spacing:.12em;color:rgba(244,237,226,.5);margin-bottom:18px}}
.l-crumbs a{{color:inherit;border-bottom:1px solid rgba(255,140,59,.3)}}
.l-prose a,.l-head p a,.l-faq a{{color:var(--amber);border-bottom:1px solid rgba(255,140,59,.35)}}
.l-prose ul{{margin:14px 0 0;padding-left:22px}}.l-prose li{{margin:8px 0}}.l-prose li::marker{{color:var(--amber)}}
.fm-factors{{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;margin-top:8px}}
.fm-factors div{{border:1px solid rgba(244,237,226,.08);background:rgba(22,19,28,.6);border-radius:14px;padding:22px}}
.fm-factors h3{{font-family:var(--serif);font-size:1.15rem;margin:0 0 8px;font-weight:500}}
.fm-factors p{{color:var(--paper-dim);font-size:.92rem;line-height:1.7;margin:0}}
@media(max-width:860px){{.fm-factors{{grid-template-columns:1fr}}}}
</style>
<script type="application/ld+json">
{LD}
</script>
{ENTITY}
<link rel="alternate" type="application/atom+xml" title="YKS Productions — Journal" href="https://yksproductions.com/blog/feed.xml" />
</head>
<body>
<script src="/js/contact.js?v=3"></script>
<script src="/js/stats.js?v=1" defer></script>

<nav class="l-nav">
  <a class="l-brand" href="/index.html">YKS<span>.</span><em>Productions</em></a>
  <a class="l-back" href="/talents.html">YKS Talents</a>
</nav>

<div class="l-cats">
  <div class="l-cats-inner">
    <a class="l-home" href="/index.html"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10.2 12 3l9 7.2V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/></svg>Home</a>
    <span class="l-cats-div" aria-hidden="true"></span>
    <a href="/talents.html">YKS Talents</a>
    <a href="/find-models.html" aria-current="page">Find models</a>
    <a href="/talents/apply.html">Free portfolio</a>
    <span class="l-cats-div" aria-hidden="true"></span>
    <a href="/india/">India</a>
    <a href="/dubai/">Dubai &amp; UAE</a>
    <a href="/fashion.html">Fashion</a>
    <a href="/blog/">Journal</a>
  </div>
</div>

<main>

<section class="l-hero">
  <div class="wrap">
    <nav class="l-crumbs" aria-label="Breadcrumb"><a href="/">Home</a> / <a href="/talents.html">YKS Talents</a> / <span aria-current="page">Find models</span></nav>
    <p class="l-eyebrow">For brands, photographers &amp; productions</p>
    <h1>Find and book models &amp; talent for <em>your shoot</em></h1>
    <p class="l-lede">Curated portfolios of models, influencers, content creators and actors aged 18–34, across India and the Middle East. Browse the platform yourself, or tell me what you&rsquo;re making and I&rsquo;ll point you to the faces that fit — and arrange everything with the talent for you. Free to browse, free to brief.</p>
    <div class="l-cta-row">
      <a class="btn btn-fill" href="#brief">Send a brief</a>
      <a class="btn btn-ghost" href="/talents.html#roster">Browse portfolios</a>
    </div>
  </div>
</section>

<section class="l-section alt" id="how">
  <div class="wrap">
    <div class="l-head">
      <h2>How finding a model <em>works here</em></h2>
      <p>YKS Talents is a platform, not an agency. Clients come to it to find talent; talent are on it for free. Every enquiry and booking runs through me. Here is the whole process.</p>
    </div>
    <div class="l-steps">
      <div class="l-step"><div class="n">01</div><h3>Browse or brief</h3><p>Look through the portfolios yourself, or send a short brief: the look, the city, the dates and what the images are for.</p></div>
      <div class="l-step"><div class="n">02</div><h3>Profiles that fit</h3><p>I come back with suitable profiles from the platform, with the work behind each face. If nothing fits, I&rsquo;ll say so.</p></div>
      <div class="l-step"><div class="n">03</div><h3>Agree the terms</h3><p>I confirm availability with the talent and agree fee, usage and release in writing. All contact goes through me.</p></div>
      <div class="l-step"><div class="n">04</div><h3>The shoot</h3><p>Shoot with your own team, or have me direct and photograph it under YKS Productions as one production.</p></div>
    </div>
  </div>
</section>

<section class="l-section">
  <div class="wrap">
    <div class="l-head">
      <h2>What YKS Talents <em>is — and isn&rsquo;t</em></h2>
    </div>
    <div class="l-prose">
      <p>I&rsquo;m Yedukrishna Suresh, a photographer and filmmaker. YKS Talents is the free portfolio platform I run alongside YKS Productions. It&rsquo;s one person, not an agency with an office and a booking desk: I read every application myself, and every booking is arranged through me.</p>
      <ul>
        <li><strong>Models, influencers, content creators and actors aged 18 to 34</strong>, based in or regularly working in India or the Middle East. Everyone is over 18.</li>
        <li><strong>100% free for talent, forever.</strong> No registration fee, no portfolio or listing fee and no paid tiers, so the people on it are there because they&rsquo;re serious, not because they paid.</li>
        <li><strong>Not a jobs board.</strong> YKS Talents doesn&rsquo;t offer jobs to talent; it gives clients a considered place to find them.</li>
        <li><strong>Privacy first.</strong> Talent names and contact details are never published or shared. All contact between clients and talent goes through me.</li>
      </ul>
    </div>
  </div>
</section>

<section class="l-section alt">
  <div class="wrap">
    <div class="l-head">
      <h2>Who you can <em>find</em></h2>
    </div>
    <div class="l-grid">
      <div class="l-card"><div class="t">Fashion</div><h3>Editorial &amp; lookbook</h3><p>Lookbooks, campaigns and editorial — faces that can carry styling and hold a silhouette.</p></div>
      <div class="l-card"><div class="t">Commercial</div><h3>Lifestyle &amp; product</h3><p>Relatable, natural faces for brand and product work that has to feel real rather than posed.</p></div>
      <div class="l-card"><div class="t">Ethnic</div><h3>Bridal, ethnic &amp; jewellery</h3><p>Hands, neckline and patience — what bridal, saree, lehenga and jewellery work demands.</p></div>
      <div class="l-card"><div class="t">Beauty</div><h3>Beauty &amp; skincare</h3><p>Clean, close-up-ready skin and expression for beauty, skincare and haircare.</p></div>
      <div class="l-card"><div class="t">E-commerce</div><h3>Catalogue &amp; e-com</h3><p>Consistency across many looks in a day, with the stamina catalogue work needs.</p></div>
      <div class="l-card"><div class="t">Social</div><h3>Influencers &amp; creators</h3><p>Creators who can shoot, present and post &mdash; for launches, UGC-style content and social campaigns.</p></div>
      <div class="l-card"><div class="t">Screen</div><h3>Actors</h3><p>Talent comfortable with dialogue, direction and multiple takes, for ad films, brand films and scripted content.</p></div>
      <div class="l-card"><div class="t">Video</div><h3>Ad films &amp; reels</h3><p>Faces comfortable in motion for digital and TV commercials, launch films and reels &mdash; stills and video from the same booking.</p></div>
      <div class="l-card"><div class="t">Where</div><h3>India &amp; the Middle East</h3><p>{city_inline}.</p></div>
    </div>
  </div>
</section>

<section class="l-section" id="cost">
  <div class="wrap">
    <div class="l-head">
      <h2>How much does it cost to <em>book a model</em> in India?</h2>
      <p>There isn&rsquo;t a single rate, and anyone quoting one without asking about your usage is guessing. Fees are agreed per project. These are the things that move the number most:</p>
    </div>
    <div class="fm-factors">
      <div><h3>Usage term</h3><p>How long the images run. Short social use is at one end; long campaign terms, or perpetual use, at the other.</p></div>
      <div><h3>Territory</h3><p>India only, the Gulf, or worldwide. Wider territory usually costs more.</p></div>
      <div><h3>Channels</h3><p>Organic social, paid ads, e-commerce, print, outdoor or packaging. The harder the images work, the higher the fee.</p></div>
      <div><h3>Shoot length</h3><p>Hours or days on set, number of looks, and any fittings beforehand.</p></div>
      <div><h3>Exclusivity</h3><p>Whether the talent can work with a competitor during your term. Most shoots don&rsquo;t need it; if yours does, it has to be paid for.</p></div>
      <div><h3>Travel</h3><p>Out-of-city shoots add travel and stay. Agree who covers what up front.</p></div>
    </div>
    <p class="l-note">Browsing YKS Talents and sending a brief cost nothing. Talent never pay to be on the platform.</p>
  </div>
</section>

<section class="l-section alt" id="usage">
  <div class="wrap">
    <div class="l-head">
      <h2>Releases &amp; usage — <em>sorted before the shoot</em></h2>
    </div>
    <div class="l-prose">
      <p>You&rsquo;re not just paying for photographs; you&rsquo;re paying for permission to use someone&rsquo;s face for a defined purpose, in defined places, for a defined time. Put the term, territory, channels and any exclusivity in writing, with a signed model release, before anyone arrives on set. It&rsquo;s the step most shoots skip and regret when a campaign wants a renewal.</p>
      <p>I arrange that paperwork with the talent for every booking, whether I&rsquo;m shooting or your own team is. It protects both sides.</p>
      <p>For the whole process &mdash; the brief, choosing faces, models versus creators, fees, releases and the shoot day &mdash; read my guide on <a href="/talents/guides/how-to-cast-models-for-a-brand-shoot.html">how to cast models for a brand shoot</a>.</p>
    </div>
  </div>
</section>

<section class="l-section" id="faq">
  <div class="wrap">
    <div class="l-head">
      <h2>Finding a model — <em>the questions I get</em></h2>
    </div>
    <div class="l-faq">
{faq_html}
    </div>
  </div>
</section>

<section class="l-cta" id="brief">
  <div class="wrap">
    <h2>Tell me the <em>brief</em></h2>
    <p>The look, the city, the dates and what it&rsquo;s for. I&rsquo;ll point you to the profiles that fit.</p>
    <ul class="l-promise">
      <li><span><b>Free.</b> Browsing and briefing cost nothing.</span></li>
      <li><span><b>Same day.</b> A reply today — not &ldquo;we&rsquo;ll revert&rdquo;.</span></li>
      <li><span><b>Straight answers.</b> If nothing fits, I&rsquo;ll tell you.</span></li>
    </ul>
    <div class="l-form-wrap">
      <p class="l-form-apply" style="margin:0 0 1.2em"><a class="btn" href="/talents/apply.html">Looking to be cast? Create your free portfolio here →</a> <span style="opacity:.75;font-size:.9em">This form is for brands and productions looking for models.</span></p>
      <form class="l-form" data-source="Casting India" data-subject="New casting brief — India" data-minmsg="20">
        <div class="row2">
          <input type="text" name="name" placeholder="Your name" required />
          <input type="tel" name="contact" placeholder="Phone / WhatsApp" required />
        </div>
        <div class="row2">
          <input type="text" name="company" placeholder="Company / brand name" autocomplete="organization" required minlength="2" />
          <select name="project_type" required aria-label="Project type">
            <option value="">Project type</option>
            <option>Ad film</option>
            <option>Fashion shoot</option>
            <option>E-commerce</option>
            <option>Event</option>
            <option>Other</option>
          </select>
        </div>
        <div class="row2">
          <input type="text" name="brand_link" placeholder="Brand / company website or Instagram" aria-label="Brand / company website or Instagram" autocomplete="url" required minlength="3" />
          <input type="email" name="email" placeholder="Email (optional)" />
        </div>
        <textarea name="message" required minlength="20" placeholder="The look you need, the city, the dates, and what it's for…"></textarea>
        <button type="submit" class="btn btn-fill">Send the brief →</button>
      </form>
      <p class="l-form-ok">✓ Thank you — your brief is in. I&rsquo;ll come back today.</p>
    </div>
  </div>
</section>

</main>

<footer class="l-foot">
  <div class="wrap">
    <div class="l-foot-inner">
      <div class="l-foot-brand">YKS<span>.</span>Productions</div>
      <div class="l-foot-links">
        <a href="/talents.html">YKS Talents</a>
        <a href="/find-models.html">Find models</a>
        <a href="/talents/guides/how-to-cast-models-for-a-brand-shoot.html">Casting guide</a>
        <a href="/talents/apply.html">Free portfolio</a>
        <a href="/index.html">Portfolio</a>
        <a href="/india/">India</a>
        <a href="/faq.html">FAQ</a>
        <a href="/privacy.html">Privacy</a>
        <a href="/quote.html">Get a quote</a>
      </div>
    </div>
    <p class="l-related">Models by city: {city_inline}</p>
    <p class="l-related">
      Shooting in a particular city? <a href="/photographer-mumbai.html">Mumbai</a> · <a href="/photographer-delhi.html">Delhi NCR</a> · <a href="/photographer-hyderabad.html">Hyderabad</a> · <a href="/photographer-chennai.html">Chennai</a> · <a href="/photographer-goa.html">Goa</a> · <a href="/fashion-photographer-bangalore.html">Fashion photographer in Bangalore</a>
    </p>
  </div>
</footer>

<script src="/js/landing.js?v=25"></script>
<script src="/js/search.js?v=13" defer></script>
<script src="/js/smart.js?v=4" defer></script>
<script src="/js/source.js?v=3"></script>
<script src="/js/preferred-source.js?v=3" defer></script>
<script src="/js/rail.js?v=6"></script>
</body>
</html>
'''
p = P('find-models.html')
old = io.open(p, encoding='utf-8').read() if os.path.exists(p) else ''
m = re.search(r'<!-- CITY-LINKS:START -->.*?<!-- CITY-LINKS:END -->\n\n', old, re.S)
if m:  # keep the block link-city-pages.py maintains
    page = page.replace('<footer class="l-foot">', m.group(0) + '<footer class="l-foot">', 1)
io.open(p, 'w', encoding='utf-8').write(page)
print('find-models.html', len(strip(re.search(r'<main>(.*)</main>', page, re.S).group(1)).split()), 'words')
