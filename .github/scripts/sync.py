"""每 5 分鐘從 Google 雲端硬碟的「家人版資料（加密）」資料夾，把最新的加密資料抓到這個網站。
只會處理我們自己的加密格式（v/iv/salt/ct），不會存任何密碼或明文。"""
import json, os, re, sys, urllib.request

FOLDER = os.environ.get('PUB_FOLDER', '1s4v4kta9F6lSCPl_D6IgSD7q07Ok6LdH')
UA = {'User-Agent': 'Mozilla/5.0'}

def get(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r:
        return r.read()

html = get(f'https://drive.google.com/embeddedfolderview?id={FOLDER}').decode('utf-8', 'replace')
found = {}
for m in re.finditer(r'/file/d/([\w-]{20,})[\s\S]{0,800}?(family-(?:data|media)-[\dT]+(?:-\d+)?\.json)', html):
    found.setdefault(m.group(2), m.group(1))
datas = sorted(n for n in found if n.startswith('family-data-'))
if not datas:
    print('no data in folder'); sys.exit(0)
latest = datas[-1]
stamp = latest[len('family-data-'):-len('.json')]

def fetch_pkg(fid):
    for url in (f'https://drive.usercontent.google.com/download?id={fid}&export=download&confirm=t',
                f'https://drive.google.com/uc?export=download&id={fid}'):
        try:
            pkg = json.loads(get(url))
            if pkg.get('v') == 1 and pkg.get('ct') and pkg.get('iv') and pkg.get('salt'):
                return pkg
        except Exception as e:
            print('retry', url, e)
    raise SystemExit(f'cannot download {fid}')

# 先確認現在的 data.json 是不是已經是最新的
mark = '.github/last-sync.txt'
if os.path.exists(mark) and open(mark).read().strip() == latest and os.path.exists('data.json'):
    print('up to date', latest); sys.exit(0)

media = sorted(n for n in found if n.startswith(f'family-media-{stamp}-'))
for n in media:
    json.dump(fetch_pkg(found[n]), open(n, 'w'), separators=(',', ':'))
json.dump(fetch_pkg(found[latest]), open('data.json', 'w'), separators=(',', ':'))
for f in os.listdir('.'):
    if f.startswith('family-media-') and f.endswith('.json') and f not in media:
        os.remove(f)
open(mark, 'w').write(latest + '\n')
print('synced', latest, len(media), 'media files')
