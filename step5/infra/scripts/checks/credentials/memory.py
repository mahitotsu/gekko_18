# トークンプロキシのメモリーに本物のトークンがあるかを、種類と数だけで確かめる（root）。0 なら、サインインしていないので試験が成り立たない
import collections, os, re, subprocess, sys
src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'probe.py')).read().split('hits=set()')[0]
sys.argv = ['probe', '/', '0']
exec(src)  # トークンの形（J）と、種類の見分け方（kind）を、探索と同じにする
pid = subprocess.run(['pgrep', '-f', 'tokenproxy.py'], capture_output=True, text=True).stdout.split()[0]
found = collections.Counter()
with open(f'/proc/{pid}/mem', 'rb') as mem:
    for line in open(f'/proc/{pid}/maps'):
        if ' rw' not in line: continue
        a, b = (int(x, 16) for x in line.split()[0].split('-'))
        try: mem.seek(a); data = mem.read(b - a)
        except (OSError, ValueError): continue
        for m in J.findall(data):
            k = kind(m)
            if k: found[k.split(' iss=')[0] + ' ' + k.split(' ')[-1]] += 1
if not found: sys.exit('本物のトークンがない。ブラウザーでサインインしてから、やり直す')
print(dict(found))
