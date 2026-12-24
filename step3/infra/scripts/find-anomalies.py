#!/usr/bin/env python3
"""
C33 用（検証計画）: Gateway、spans、DNS、VPC Flow Logs の記録から、拒否の多発と見慣れない宛先を拾う。

- 拒否: Cedar の拒否（MCP 用 Gateway のログ）と、401、403、429 の応答（spans）を、利用者ごとに 10 分の枠で数える。
  しきい値以上の枠だけを「人に回す」とする。
- 止めた名前: DNS Firewall が止めた名前解決。
- 断った接続: Squid が断った、許可リストにない宛先への接続（E14）。
- git: git proxy が断った要求と、push の一覧（だれの VM から、どのリポジトリへ）。GitHub の上では、push した人は全員 App の名前になる。
- 名前を引いていない宛先: 外向きの通信の宛先のうち、DNS の応答に出てこない IP（IP の直接指定）。

使い方: scripts/find-anomalies.py <開始> <終了> [しきい値]   （時刻は ISO 8601。例 2026-12-20T14:00+09:00。既定のしきい値は 5）
Flow Logs の時刻は 1 分ほどずれ、届くまで 10 分ほどかかる。Squid と git proxy の記録も、検索に出るまで数分遅れることがある。期間は前後に余裕を持たせる。
AWS CLI の認証情報で、ログと CloudFormation と EC2 を読める必要がある。ログの保存は 7 日（spans は 30 日）。
"""
import collections
import datetime
import ipaddress
import json
import subprocess
import sys
import time

REGION = "ap-northeast-1"
VPC = ipaddress.ip_network("10.18.0.0/16")
BIN = 600
KNOWN_BLOCKED = {  # ふつうの作業でも止まる名前。止まっても困らない
    "time.aws.com.",  # AL2023 の chrony。時刻は 169.254.169.123 で合う
    "mobile.events.data.microsoft.com.",  # code-server（VS Code のサーバー）のテレメトリ
    "ec2.ap-northeast-1.amazonaws.com.",  # CloudWatch agent が VM のタグを読もうとする。VM のロールに権限はなく、なくても動く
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
    """期間に登録されていた private IP から、開発者を引く。

    IP は登録で決まり、VM を作り直しても変わらない（C54）。今の登録は SSM パラメーターにある。登録を外すと消え、IP は次の人に
    使われうるので、期間の後に変わった分は、登録用の Lambda のログで戻す。期間の中で持ち主が替わった IP は、全員を並べる。
    """
    now = {p["Name"].rsplit("/", 1)[1]: p["Value"] for p in aws("ssm", "get-parameters-by-path", "--path", "/gekko18/ips")["Parameters"]}
    found = {ip: {user} for ip, user in now.items()}
    group = log_group("Gekko18Users", "UsersLogs")
    events = [json.loads(e["message"]) | {"t": e["timestamp"] // 1000} for e in
              aws("logs", "filter-log-events", "--log-group-name", group, "--filter-pattern", "{ $.ips[0] = * }")["events"]]
    for e in sorted(events, key=lambda e: e["t"], reverse=True):  # 新しい順に、今の状態から巻き戻す
        if e["t"] < start:
            break
        for ip in e["ips"]:
            if e["action"] == "remove":
                found.setdefault(ip, set()).add(e["user"])
            elif e["t"] > end + DNS_AFTER:
                found.get(ip, set()).discard(e["user"])  # 期間の後に登録した人
    owners = {ip: "か".join(sorted(v)) for ip, v in found.items() if v}
    owners["127.0.0.1"] = "git proxy"  # Squid から見た、同じ EC2 の git proxy
    for r in aws("ec2", "describe-instances", "--filters", "Name=tag:gekko18-role,Values=proxy")["Reservations"]:
        for n in (n for i in r["Instances"] for n in i.get("NetworkInterfaces", [])):
            owners[n["PrivateIpAddress"]] = "proxy"
    return owners


def squid_denials(start: int, end: int) -> collections.Counter:
    """Squid が断った接続。頼まれた先で断ったもの（TCP_DENIED）と、SNI で切ったもの（bump=terminate）を、送り元と宛先で数える。"""
    n = collections.Counter()
    for row in query("gekko18-egress", start, end, "filter @logStream not like /-git$/ and @message like /TCP_DENIED|bump=terminate/ | fields @message"):
        _, src, _, _, url, sni, *_ = row["@message"].split()
        sni = sni.removeprefix("sni=")
        n[(src, url if sni == "-" or url.startswith(sni + ":") else f"{url}（SNI は {sni}）")] += 1
    return n


def git_requests(start: int, end: int) -> tuple[collections.Counter, list[tuple]]:
    """git proxy が断った要求の数と、push（時刻、送り元、リポジトリ、結果、バイト数）。push の可否の最後の判定（main の保護など）は GitHub がする。"""
    refused, pushes = collections.Counter(), []
    for row in query("gekko18-egress", start, end,
                     "filter @logStream like /-git$/ and (@message like / 403 / or @message like /POST .*git-receive-pack/) | fields @message"):
        t, src, status, _, method, *path, op, up, _ = row["@message"].split(" ")
        path = " ".join(path)
        if status == "403":
            refused[(src, method, path)] += 1
        elif method == "POST" and op == "op=git-receive-pack":
            pushes.append((float(t), src, path.removesuffix("/git-receive-pack").strip("/"), status, int(up.removeprefix("up="))))
    return refused, sorted(pushes)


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
        hit = name not in KNOWN_BLOCKED and name != f"{owners.get(src)}."  # VM が自分のホスト名を引く
        escalated += hit
        print(f"{'人に回す' if hit else '記録だけ'}  {src} {owners.get(src, '不明')}  {name}  {n} 回")
    print("\n## Squid が断った接続（既知の名前のほかは人に回す）")
    for (src, url), n in sorted(squid_denials(start, end).items()):
        hit = url.rsplit(":", 1)[0] + "." not in KNOWN_BLOCKED
        escalated += hit
        print(f"{'人に回す' if hit else '記録だけ'}  {src} {owners.get(src, '不明')}  {url}  {n} 回")
    refused, pushes = git_requests(start, end)
    print("\n## git proxy が断った要求（人に回す）")
    for (src, method, path), n in sorted(refused.items()):
        escalated += 1
        print(f"人に回す  {src} {owners.get(src, '不明')}  {method} {path}  {n} 回")
    print("\n## push（記録だけ）")
    for t, src, repo, status, up in pushes:
        print(f"記録だけ  {hhmm(t)}  {src} {owners.get(src, '不明')}  {repo}  HTTP {status}  {up} バイト")
    direct = collections.Counter()
    for row in query(log_group("Gekko18Network", "FlowLogs"), start, end,
                     "filter isIpv4InSubnet(srcAddr, '10.18.0.0/16') and not isIpv4InSubnet(dstAddr, '10.18.0.0/16') "
                     "and srcPort != 443 "  # proxy が CloudFront に返す応答を除く
                     "| stats sum(bytes) as b by srcAddr, dstAddr, dstPort, action"):
        if ipaddress.ip_address(row["srcAddr"]) in VPC and row["dstAddr"] not in resolved:
            direct[(row["srcAddr"], row["dstAddr"], row["dstPort"], row["action"])] += int(float(row["b"]))
    print("\n## 名前を引いていない宛先（人に回す）")
    for (src, dst, port, action), b in sorted(direct.items()):
        escalated += 1
        print(f"人に回す  {src} {owners.get(src, '不明')}  {dst}:{port}  {action}  {b} バイト")
    print(f"\n人に回す件数: {escalated}")


main()
