#!/usr/bin/env python3
"""
C33 用（検証計画）: Gateway、spans、DNS、VPC Flow Logs の記録から、拒否の多発と見慣れない宛先を拾う。

- 拒否: Cedar の拒否（MCP 用 Gateway のログ）と、401、403、429 の応答（spans）を、利用者ごとに 10 分の枠で数える。
  しきい値以上の枠だけを「人に回す」とする。
- 止めた名前: DNS Firewall が止めた名前解決。
- 名前を引いていない宛先: 外向きの通信の宛先のうち、DNS の応答に出てこない IP（IP の直接指定）。

使い方: scripts/find-anomalies.py <開始> <終了> [しきい値]   （時刻は ISO 8601。例 2026-12-20T14:00+09:00。既定のしきい値は 5）
Flow Logs の時刻は 1 分ほどずれ、届くまで 10 分ほどかかる。期間は前後に余裕を持たせる。
AWS CLI の認証情報で、ログと CloudFormation と EC2 を読める必要がある。ログの保存は 7 日（spans は 30 日）。
"""
import collections
import datetime
import ipaddress
import json
import re
import subprocess
import sys
import time

REGION = "ap-northeast-1"
VPC = ipaddress.ip_network("10.18.0.0/16")
BIN = 600
KNOWN_BLOCKED = {  # ふつうの作業でも止まる名前。止まっても困らない
    "time.aws.com.",  # AL2023 の chrony。時刻は 169.254.169.123 で合う
    "mobile.events.data.microsoft.com.",  # code-server（VS Code のサーバー）のテレメトリ
    "downloads.claude.ai.",  # Claude Code。更新は管理者が行うので要らない
}
DNS_LOOKBACK = 6 * 3600  # 期間の前に引いた名前（キャッシュと、つないだままの接続）も「引いた」とみなす
DNS_AFTER = 300  # Flow Logs の時刻は早めにずれることがあるので、期間の少し後に引いた名前も見る


def aws(*args: str):
    out = subprocess.run(["aws", *args, "--region", REGION, "--output", "json"], check=True, capture_output=True, text=True).stdout
    return json.loads(out) if out.strip() else {}


def log_group(stack: str, prefix: str) -> str:
    for r in aws("cloudformation", "list-stack-resources", "--stack-name", stack)["StackResourceSummaries"]:
        if r["ResourceType"] == "AWS::Logs::LogGroup" and r["LogicalResourceId"].startswith(prefix):
            return r["PhysicalResourceId"]
    raise SystemExit(f"{stack} に {prefix} のロググループがない")


def query(group: str, start: int, end: int, q: str) -> list[dict]:
    # ロググループができる前の期間を渡すと、Logs Insights は失敗する
    created = next(g["creationTime"] for g in aws("logs", "describe-log-groups", "--log-group-name-prefix", group)["logGroups"]
                   if g["logGroupName"] == group) // 1000
    if end <= created:
        print(f"注意: この期間の {group} の記録はない", file=sys.stderr)
        return []
    start = max(start, created)
    qid = aws("logs", "start-query", "--log-group-name", group, "--start-time", str(start), "--end-time", str(end),
              "--query-string", q + " | limit 10000")["queryId"]
    while True:
        r = aws("logs", "get-query-results", "--query-id", qid)
        if r["status"] == "Complete":
            break
        if r["status"] not in ("Running", "Scheduled"):
            raise SystemExit(f"問い合わせに失敗した: {r['status']}")
        time.sleep(1)
    if len(r["results"]) >= 10000:
        print(f"注意: {group} の結果が 10000 件で切れた。期間を短くする", file=sys.stderr)
    return [{f["field"]: f["value"] for f in row} for row in r["results"]]


def hhmm(sec: float) -> str:
    return datetime.datetime.fromtimestamp(sec).astimezone().strftime("%m-%d %H:%M")


def vm_owners(start: int, end: int) -> dict[str, str]:
    """期間に動いていた VM の private IP から、開発者を引く。

    VM を終了するとタグを引けなくなるので、登録の Lambda（Front）のログを使う（C54）。IP は別の VM に使い回されるので、
    期間に重なる登録だけを見る。期間の中で複数の開発者が同じ IP を使ったときは、全員を並べる。
    """
    fn = next(r["PhysicalResourceId"] for r in aws("cloudformation", "list-stack-resources", "--stack-name", "Gekko18Front")["StackResourceSummaries"]
              if r["ResourceType"] == "AWS::Lambda::Function" and r["LogicalResourceId"].startswith("Register"))
    events = aws("logs", "filter-log-events", "--log-group-name", f"/aws/lambda/{fn}", "--filter-pattern", "registered")["events"]
    up, spans = {}, []
    for e in sorted(events, key=lambda e: e["timestamp"]):
        t, msg = e["timestamp"] // 1000, e["message"]
        if m := re.match(r"registered (i-\w+) \(([\d.]+)\) as (\S+)", msg):
            up[m[1]] = (m[2], m[3], t)
        elif (m := re.match(r"deregistered (?:stale )?(i-\w+) from", msg)) and m[1] in up:
            spans.append((*up.pop(m[1]), t))
    spans += [(*v, None) for v in up.values()]
    found = collections.defaultdict(set)
    for ip, owner, since, until in spans:
        if since < end + DNS_AFTER and (until is None or until + DNS_AFTER > start):
            found[ip].add(owner)
    owners = {ip: "か".join(sorted(v)) for ip, v in found.items()}
    for r in aws("ec2", "describe-instances")["Reservations"]:  # 中継など、登録の Lambda が扱わないもの
        for i in r["Instances"]:
            tags = {t["Key"]: t["Value"] for t in i.get("Tags", [])}
            for n in i.get("NetworkInterfaces", []):
                owners.setdefault(n["PrivateIpAddress"], tags.get("Owner") or tags.get("Name", ""))
    return owners


def main() -> None:
    if len(sys.argv) < 3:
        raise SystemExit(__doc__)
    start, end = (int(datetime.datetime.fromisoformat(a).timestamp()) for a in sys.argv[1:3])
    threshold = int(sys.argv[3]) if len(sys.argv) > 3 else 5
    escalated = 0

    # 1. 拒否
    denials = collections.Counter()
    for row in query(log_group("Gekko18Gateway", "McpLogs"), start, end,
                     'filter body.policy.decision = "DENY" | fields @message'):
        m = json.loads(row["@message"])
        who = m["body"]["policy"].get("principal", {}).get("entityId", "不明")
        denials[(m["event_timestamp"] // 1000 // BIN * BIN, who, "Cedar の拒否")] += 1
    subs, codes = {}, []
    for row in query("aws/spans", start, end,
                     "filter name = 'AgentCore.Gateway.InboundAuth' or attributes.http.response.status_code in [401, 403, 429] | fields @message"):
        m = json.loads(row["@message"])
        a = m["attributes"]
        if "jwt.sub" in a:
            subs[a.get("aws.request.id")] = a["jwt.sub"]
        elif m.get("kind") == "SERVER" and a.get("http.response.status_code") in (401, 403, 429):
            codes.append((m["startTimeUnixNano"] // 10**9, a.get("aws.request.id"), a["http.response.status_code"]))
    for t, rid, code in codes:
        denials[(t // BIN * BIN, subs.get(rid, "不明"), f"HTTP {code}")] += 1
    print(f"## 利用者ごとの拒否（10 分に {threshold} 件以上を人に回す）")
    for (t, who, what), n in sorted(denials.items()):
        hit = n >= threshold
        escalated += hit
        print(f"{'人に回す' if hit else '記録だけ'}  {hhmm(t)}  {who}  {what}  {n} 件")

    # 2. 止めた名前と、3. 名前を引いていない宛先
    resolved, blocked = set(), collections.Counter()
    for row in query(log_group("Gekko18Network", "DnsLogs"), start - DNS_LOOKBACK, end + DNS_AFTER, "filter ispresent(query_name) | fields @timestamp, @message"):
        m = json.loads(row["@message"])
        resolved |= {x.get("Rdata") for x in m.get("answers", [])}
        t = datetime.datetime.fromisoformat(m["query_timestamp"].replace("Z", "+00:00")).timestamp()
        if m.get("firewall_rule_action") == "BLOCK" and start <= t < end:
            blocked[(m["srcaddr"], m["query_name"])] += 1
    owners = vm_owners(start, end)
    print("\n## DNS Firewall が止めた名前（既知の名前のほかは人に回す）")
    for (src, name), n in sorted(blocked.items()):
        hit = name not in KNOWN_BLOCKED
        escalated += hit
        print(f"{'人に回す' if hit else '記録だけ'}  {src} {owners.get(src, '不明')}  {name}  {n} 回")
    direct = collections.Counter()
    for row in query(log_group("Gekko18Network", "FlowLogs"), start, end,
                     "filter isIpv4InSubnet(srcAddr, '10.18.0.0/16') and not isIpv4InSubnet(dstAddr, '10.18.0.0/16') "
                     "and srcPort != 80 "  # 中継が CloudFront に返す応答を除く
                     "| stats sum(bytes) as b by srcAddr, dstAddr, dstPort, action"):
        if ipaddress.ip_address(row["srcAddr"]) in VPC and row["dstAddr"] not in resolved:
            direct[(row["srcAddr"], row["dstAddr"], row["dstPort"], row["action"])] += int(float(row["b"]))
    print("\n## 名前を引いていない宛先（人に回す）")
    for (src, dst, port, action), b in sorted(direct.items()):
        escalated += 1
        print(f"人に回す  {src} {owners.get(src, '不明')}  {dst}:{port}  {action}  {b} バイト")
    print(f"\n人に回す件数: {escalated}")


main()
