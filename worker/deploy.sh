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

# —— 部署后冒烟 ——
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
