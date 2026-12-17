#!/usr/bin/env sh
# IndexNow 主动提交：把改动过的 URL 直接推给 Bing / Yandex / Seznam 等，
# 不用等它们下次自己爬（对只有一个页面的站来说，这几乎是唯一的「立刻被看见」手段）。
#
# 前提：站点根目录要有 key 文件 <key>.txt，内容就是 key 本身。
#   ask    → assets/61871522ecdbd238cace8d308cc6b0e0.txt   （已在仓库里）
#   blog   → public/61871522ecdbd238cace8d308cc6b0e0.txt   （已在仓库里）
#   seek   → examples/61871522ecdbd238cace8d308cc6b0e0.txt （已在仓库里）
#
# 用法：
#   ./indexnow.sh                      # 提交本仓库 sitemap 里的全部 URL（默认 ask）
#   ./indexnow.sh <origin> <url>...    # 任意站点：脚本不猜，URL 你给
#
# 为什么在 deploy.sh 里跑：key 文件早就在仓库里了，但一直没有任何代码去 ping ——
# 等于给别人看了把钥匙却从没开过门。
set -e
cd "$(dirname "$0")"

KEY=61871522ecdbd238cace8d308cc6b0e0
ORIGIN="https://ask.whyiyhw.com"

if [ "$#" -ge 2 ]; then
  ORIGIN="$1"; shift
  urls="$*"
else
  # 从本地 sitemap 摘 URL：宁可少提交，也不猜一个可能 404 的地址
  # 逐条摘（sitemap 可能被压成一行；sed 按行匹配会漏）
  urls=$(grep -o '<loc>[^<]*<\/loc>' assets/sitemap.xml | sed 's/<loc>//;s/<\/loc>//')
fi

[ -n "${urls}" ] || { echo "indexnow: no urls" >&2; exit 0; }

json_urls=""
for u in ${urls}; do
  json_urls="${json_urls}${json_urls:+,}\"${u}\""
done

body="{\"host\":\"$(printf '%s' "${ORIGIN}" | sed 's|^[^/]*//||')\",\"key\":\"${KEY}\",\"keyLocation\":\"${ORIGIN}/${KEY}.txt\",\"urlList\":[${json_urls}]}"

# IndexNow 端点：一次 POST 最多 10k URL；返回 200/202 就算受理（不代表一定收录）
code=$(curl -s -o /tmp/indexnow.out -w '%{http_code}' \
  -X POST "https://api.indexnow.org/indexnow" \
  -H 'content-type: application/json; charset=utf-8' \
  -d "${body}" || true)

echo "indexnow: ${ORIGIN} → HTTP ${code}"
[ "${code}" = "200" ] || [ "${code}" = "202" ] || {
  echo "  (non-fatal) 响应: $(head -c 200 /tmp/indexnow.out 2>/dev/null)" >&2
}
