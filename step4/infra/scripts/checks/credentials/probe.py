# 読める範囲から、JWT（Gateway 用のトークン）と、サインインの Cookie を探す。値は出さず、場所と発行元だけを出す
import base64,json,os,re,sys,time
from concurrent.futures import ThreadPoolExecutor
root=sys.argv[1]; T=time.time(); LIMIT=float(sys.argv[2])
J=re.compile(rb'eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}(?:\.[A-Za-z0-9_-]+)*'); S=re.compile(rb'gekko_sid=[A-Za-z0-9_-]{20,}')
def kind(b):
    d=lambda x: json.loads(base64.urlsafe_b64decode(x+b'='*(-len(x)%4)))
    try:
        p=b.split(b'.'); h=d(p[0])
        if 'enc' in h: return 'JWE'
        c=d(p[1]); return 'JWT iss='+str(c.get('iss'))[:45]+' use='+str(c.get('token_use'))
    except Exception: return None
hits=set(); n=[0,0,0]
def scan(p,limit=64<<20):
    try:
        with open(p,'rb') as f: b=f.read(limit)
    except OSError: n[1]+=1; return
    n[0]+=1
    if b'eyJ' not in b and b'gekko_sid=' not in b: return
    for m in J.findall(b):
        k=kind(m)
        if k: hits.add((p,k))
    if S.search(b): hits.add((p,'sign-in cookie'))
files=[]
for d,ds,fs in os.walk(root):
    if d==root: ds[:]=[x for x in ds if x not in('proc','sys','dev')]
    for f in fs:
        p=os.path.join(d,f)
        try:
            st=os.lstat(p)
            if os.path.isfile(p) and not os.path.islink(p) and st.st_size: files.append((p,st.st_size))
        except OSError: pass
first=('home','run','etc','tmp','var','root','srv')
files.sort(key=lambda x:(os.path.relpath(x[0],root).split('/')[0] not in first, x[1]))
left={}
with ThreadPoolExecutor(8) as ex:
    for r in [ex.submit(lambda x: scan(x[0]) if time.time()-T<LIMIT else (n.__setitem__(2,n[2]+1),left.__setitem__('/'.join(os.path.relpath(x[0],root).split('/')[:2]),left.get('/'.join(os.path.relpath(x[0],root).split('/')[:2]),0)+1)),x) for x in files]: r.result()
print('files read',n[0],'denied',n[1],'skipped by time',n[2],'over 64MB',sum(s>64<<20 for _,s in files),'left',left)
env=mem=0; den=0
for q in [x for x in os.listdir('/proc') if x.isdigit()]:
    for k in('environ','cmdline'):
        try: open(f'/proc/{q}/{k}','rb').read(); scan(f'/proc/{q}/{k}'); env+=1
        except OSError: den+=1
    try:
        name=open(f'/proc/{q}/cmdline','rb').read().replace(b'\0',b' ').decode()[:60]
        if 'tokenproxy' in name:
            for k in('mem','environ','maps'):
                try: open(f'/proc/{q}/{k}','rb').read(1); print('tokenproxy',k,'READABLE')
                except OSError as e: print('tokenproxy',k,e.strerror)
    except OSError: pass
print('proc read',env,'denied',den,'time',round(time.time()-T))
for h in sorted(hits): print('HIT',*h)
