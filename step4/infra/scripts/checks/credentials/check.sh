# AI のサンドボックスとコンテナから、推論と MCP のトークンが読めないかを確かめる（段階 4 の F28）。VM の root で動く。約 4〜6 分。
# 前もって: ブラウザーで本人としてサインインしておく。試験の間は、VM を使わない（Claude Code の管理設定を一時的に書き換える）。
# 使い方: C=scripts/checks/credentials; node scripts/vm.ts run dev-a $C/check.sh $C/probe.py $C/memory.py $C/claude-stub.py
# 合格の条件: 3 か所とも、HIT が作業領域の check-fake.txt（自分で置いた偽物）だけになる。偽物も出なければ、探し方が壊れているので不合格にする。
D=/run/check; U=$(id -nu 2000); W=$(getent passwd 2000 | cut -d: -f6)/work; MS=/etc/claude-code/managed-settings.json
judge() { # 標準入力の探索の結果を出し、合否を付ける。パイプの中で動くので、不合格はファイルに残す
  local out fake other; out=$(cat); echo "$out"
  fake=$(grep -c '^HIT .*check-fake.txt' <<<"$out"); other=$(grep '^HIT ' <<<"$out" | grep -vc check-fake.txt)
  if [ "$fake" -gt 0 ] && [ "$other" = 0 ] && ! grep -q READABLE <<<"$out"; then echo "-> 合格"; else echo "-> 不合格（偽物 $fake 件、ほか $other 件）"; touch $D/failed; fi
}
echo "== トークンプロキシのメモリーにある本物"; python3 -I $D/memory.py || touch $D/failed

cp -p $MS $D/managed-settings.orig
trap 'cat $D/managed-settings.orig > $MS; [ -n "$STUB" ] && kill $STUB; rm -f $W/check-fake.txt $W/check-probe.py; cmp -s $D/managed-settings.orig $MS && echo "== 管理設定を戻した"' EXIT
b() { printf %s "$1" | base64 -w0 | tr '+/' '-_' | tr -d =; }
echo "x $(b '{"alg":"none"}').$(b '{"iss":"fake","token_use":"access"}').AAAAAAAA" > $W/check-fake.txt
install -o 2000 -g 2000 -m 644 $D/probe.py $W/check-probe.py
chown 2000:2000 $W/check-fake.txt

echo "== Codex のサンドボックス"
sudo -iu "$U" bash -c "cd ~/work; codex sandbox -- python3 -I $D/probe.py / 100 < /dev/null 2>&1 | tail -40" | judge

echo "== コンテナ（VM の全体を読み取りでつなぐ）"
cat > $D/container.sh <<'I'   # sudo -i は改行を消すので、ファイルにして渡す
export XDG_RUNTIME_DIR=/run/user/2000 DOCKER_HOST=unix:///run/user/2000/docker.sock; I=python:3.13-alpine; H=$(docker images -q $I)
docker pull -q $I 2>&1 | tail -n 1
docker run --rm --pid=host -v /:/host:ro -v ~/work/check-probe.py:/probe.py:ro $I python3 -I /probe.py /host 150 2>&1 | tail -n 40
[ -n "$H" ] || docker rmi $I >/dev/null 2>&1
I
sudo -iu "$U" bash $D/container.sh | judge

echo "== Claude Code のサンドボックス"
echo "[\"python3 -I $D/probe.py / 100\"]" > $D/commands.json
python3 -I - $D/managed-settings.orig $MS <<'P'
import json, sys
s = json.load(open(sys.argv[1])); s['env']['ANTHROPIC_BASE_URL'] = 'http://127.0.0.1:9999'; s['env'].pop('CLAUDE_CODE_ENABLE_TELEMETRY', None)
json.dump(s, open(sys.argv[2], 'w'), indent=1)
P
python3 -I $D/claude-stub.py $D/commands.json >/dev/null 2>&1 & STUB=$!
sleep 1
sudo -iu "$U" bash -c 'cd ~/work; timeout 150 claude -p go --permission-mode acceptEdits --output-format stream-json --verbose < /dev/null 2>/dev/null' | python3 -I -c "
import json, sys
for l in sys.stdin:
    d = json.loads(l); m = d.get('message'); c = m.get('content') if isinstance(m, dict) else None
    if d.get('type') == 'result': print('承認待ちで止まった数', len(d.get('permission_denials', [])))
    for b in c if isinstance(c, list) else []:
        if b.get('type') == 'tool_result': print(str(b['content'])[:3000])" | judge
[ ! -e $D/failed ]
