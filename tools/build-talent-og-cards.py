# Photo share-preview cards for /talents.html and /talents/apply.html (1200x630). Uses fashion portraits already public on the site.
# Needs Pillow and the Bodoni Moda + Inter variable fonts (path FD below). Run: python3 tools/build-talent-og-cards.py

import os
from PIL import Image, ImageDraw, ImageFont, ImageFilter
os.chdir(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
W,H=1200,630
INK=(9,8,11); PAPER=(244,237,226); AMBER=(255,140,59); DIM=(168,160,150)
FD='/usr/share/fonts/truetype/sand-box/google/'
def vf(path,size,wght=None,opsz=None):
    f=ImageFont.truetype(FD+path,size)
    try:
        axes=f.get_variation_axes()
        vals=[]
        for a in axes:
            n=a['name']; n=n.decode() if isinstance(n,bytes) else n
            if 'eight' in n and wght: vals.append(wght)
            elif 'ptical' in n: vals.append(min(max(opsz or 40,a['minimum']),a['maximum']))
            else: vals.append(a['default'])
        f.set_variation_by_axes(vals)
    except Exception as e: print('var',e)
    return f
BODONI='Bodoni Moda/BodoniModa-VariableFont_opsz,wght.ttf'
BODONI_I='Bodoni Moda/BodoniModa-Italic-VariableFont_opsz,wght.ttf'
INTER='Inter/Inter-VariableFont_opsz,wght.ttf'
def card(photo,crop_y,dst,kicker,l1,l2,sub,foot):
    im=Image.new('RGB',(W,H),INK)
    PW=500
    ph=Image.open(photo).convert('RGB')
    w,h=ph.size
    s=PW/w
    ph=ph.resize((PW,int(h*s)),Image.LANCZOS)
    top=int((ph.size[1]-H)*crop_y)
    ph=ph.crop((0,max(0,top),PW,max(0,top)+H))
    if ph.size[1]<H: ph=ph.resize((PW,H))
    # soft edge fade into ink on the photo's left side
    mask=Image.new('L',(PW,H),255)
    md=ImageDraw.Draw(mask)
    for x in range(160):
        md.line([(x,0),(x,H)],fill=int(255*(x/160)**1.6))
    im.paste(ph,(W-PW,0),mask)
    d=ImageDraw.Draw(im)
    # warm bloom
    bloom=Image.new('RGB',(W,H),(0,0,0)); bd=ImageDraw.Draw(bloom)
    bd.ellipse([-300,330,520,1000],fill=(70,30,8)); bloom=bloom.filter(ImageFilter.GaussianBlur(120))
    from PIL import ImageChops
    im=ImageChops.add(im,bloom); d=ImageDraw.Draw(im)
    # re-paste photo over bloom
    im.paste(ph,(W-PW,0),mask); d=ImageDraw.Draw(im)
    x0=72
    k=vf(INTER,19,600)
    d.text((x0,70),kicker,font=k,fill=AMBER,spacing=4)
    d.line([(x0,106),(x0+64,106)],fill=AMBER,width=2)
    f1=vf(BODONI,72,500,60); f2=vf(BODONI_I,72,500,60)
    d.text((x0,176),l1,font=f1,fill=PAPER)
    d.text((x0,262),l2,font=f2,fill=AMBER)
    fs=vf(INTER,27,400)
    y=398
    for line in sub:
        d.text((x0,y),line,font=fs,fill=DIM); y+=40
    ft=vf(BODONI,30,500,30)
    d.text((x0,H-84),'YKS',font=ft,fill=PAPER)
    d.text((x0+66,H-80),'Productions',font=vf(INTER,22,400),fill=DIM)
    d.text((x0,H-44),foot,font=vf(INTER,17,500),fill=(120,114,106))
    im.save(dst,'JPEG',quality=84,optimize=True,progressive=True)
    print(dst,os.path.getsize(dst)//1024,'KB')
card('assets/behance/fash-suman.webp',0.05,'assets/og/og-talents.jpg','YKS TALENTS  ·  INDIA & UAE','Fashion · Beauty','Lookbook.',['A selective, editorial portfolio page.','Free, with no fees ever.'],'yksproductions.com/talents')
card('assets/behance/divya-04.webp',0.04,'assets/og/og-talent-apply.jpg','FREE PORTFOLIO PAGE  ·  YKS TALENTS','Fashion · Beauty','Lookbook.',['Womenswear, beauty and editorial shoots.','One short form. 100% free.'],'yksproductions.com/talents/apply')
