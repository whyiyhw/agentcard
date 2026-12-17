#!/usr/bin/env sh
# 一键部署：同步前端到 assets → wrangler deploy → 生产冒烟
# 用法：./worker/deploy.sh  或  cd worker && ./deploy.sh
#   SKIP_SMOKE=1 ./deploy.sh                跳过冒烟
#   SMOKE_URL=https://x.com/api ./deploy.sh 指定冒烟地址（默认取 config.js 里的 SITE.origin）
set -e
cd "$(dirname "$0")"
./sync-assets.sh
npx wrangler deploy

[ -n "$SKIP_SMOKE" ] && { echo "smoke skipped (SKIP_SMOKE set)"; exit 0; }

# —— SEO / 安全面冒烟 ——
# 这些是刚补的「机器消费面」：HTML 骨架、canonical、favicon、HSTS、https 强制。
# 它们坏掉不会让人看见 —— 人打开页面一切正常，只有爬虫和浏览器慢慢不认你，
# 所以必须在部署这一步当场核对，而不是等一周后去 Search Console 看才发现。
#
# 注意 UA：首页对 curl/wget/httpie 会分流成 ANSI 名片（这是设计），
# 所以凡是要看 HTML 的检查都必须带浏览器 UA，否则永远红。
origin="$(sed -n 's/.*origin: *"\([^"]*\)".*/\1/p' config.js | head -1)"
http_origin="$(printf '%s' "$origin" | sed 's|^https://|http://|')"
UA='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
echo "→ seo smoke: $origin"

seo_fail=0
chk() { # chk <label> <claim>
  if sh -c "$2" >/dev/null 2>&1; then
    echo "   ✓ $1"
  else
    echo "   ❌ $1"
    seo_fail=1
  fi
}

chk "首页 200"        "curl -s -A '$UA' -o /dev/null -w '%{http_code}' '$origin/' | grep -q 200"
chk "DOCTYPE"         "curl -s -A '$UA' '$origin/' | head -3 | grep -q '<!DOCTYPE html>'"
chk "html lang"       "curl -s -A '$UA' '$origin/' | head -3 | grep -q '<html lang='"
chk "canonical"       "curl -s -A '$UA' '$origin/' | grep -q 'rel=\"canonical\" href=\"$origin/\"'"
chk "h1"              "curl -s -A '$UA' '$origin/' | grep -q '<h1'"
chk "favicon.ico"     "curl -s -A '$UA' -o /dev/null -w '%{http_code}' '$origin/favicon.ico' | grep -q 200"
chk "HSTS 头"         "curl -s -A '$UA' -D - -o /dev/null '$origin/' | grep -qi 'strict-transport-security'"
chk "http→https 301"  "curl -s -A '$UA' -o /dev/null -w '%{http_code}' '$http_origin/' | grep -q 301"
chk "robots Sitemap"  "curl -s -A '$UA' '$origin/robots.txt' | grep -q 'Sitemap: $origin/sitemap.xml'"
chk "404 有内容"      "curl -s -A '$UA' '$origin/definitely-not-a-page' | grep -qi '<html'"

[ "$seo_fail" -eq 0 ] || echo "   ⚠ SEO 冒烟有失败项（AI 冒烟继续，不影响）" >&2

# —— AI 链路冒烟 ——
# 真打一发 /api，没拿到 answer 就红着退出。为什么必须有：前端拿不到 answer 会静默回退本地脚本
# 应答，页面看着一切正常——没有这一步，一个 AI 全挂的版本能悄悄上线并活很久。
url="${SMOKE_URL:-$(sed -n 's/.*origin: *"\([^"]*\)".*/\1/p' config.js | head -1)/api}"
echo "→ smoke: POST $url"

i=1
while [ "$i" -le 3 ]; do
  resp=$(curl -s --max-time 60 "$url" \
    -H 'content-type: application/json' \
    -d '{"q":"ping","lang":"zh","sid":"deploy-smoke"}' || true)
  case "$resp" in
    *'"answer"'*) echo "✅ smoke ok — AI 链路通"; exit 0 ;;
  esac
  echo "   attempt $i/3: $(printf '%s' "$resp" | head -c 200)"
  i=$((i + 1))
  [ "$i" -le 3 ] && sleep 5   # 新版本传播有几秒延迟，别误报红
done

echo "❌ smoke failed — 部署上去了，但 AI 链路是坏的。查：npx wrangler tail ask" >&2
exit 1
