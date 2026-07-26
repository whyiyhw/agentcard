#!/usr/bin/env sh
# 把根目录 index.html 同步到 worker/assets/（部署前必须一致）
# 用法：./worker/sync-assets.sh
set -e
cd "$(dirname "$0")"

src="../index.html"
dst="assets/index.html"

if [ ! -f "$src" ]; then
  echo "error: missing $src" >&2
  exit 1
fi

mkdir -p assets
cp "$src" "$dst"

if ! cmp -s "$src" "$dst"; then
  echo "error: sync failed — $dst still differs from $src" >&2
  exit 1
fi

echo "synced $src → $dst"

# —— 必需资产检查 ——
# resume.pdf / resume-en.pdf 被 .gitignore 排除（防止有人从 GitHub raw 绕过邮箱门控直接下载），
# 代价是 git 和 CI 都看不见它们在不在——文件没了照样能部署成功，然后 send_resume 发出去的是死链。
# 这道检查就是那份缺失的兜底：少一个就红着退出，别再让「链接 404」由收件人来替你发现。
missing=""
for f in resume.pdf resume-en.pdf brief.pdf; do
  [ -s "assets/$f" ] || missing="$missing $f"
done

if [ -n "$missing" ]; then
  echo "error: assets/ 缺少必需文件:$missing" >&2
  echo "  这些 PDF 不在 git 里，只存在于本机。用 Chrome headless 从 pdf-src/ 重出：" >&2
  echo '  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new \' >&2
  echo '    --no-pdf-header-footer --virtual-time-budget=15000 \' >&2
  echo '    --print-to-pdf=worker/assets/resume.pdf pdf-src/resume.html' >&2
  echo "  注意 macOS 没有 timeout 命令，且 --headless=new 打完不退出，需要自己收尸。" >&2
  echo "  出完抽文字确认汉字没变成康熙部首（⼯ vs 工），用 pdfminer 或 PyMuPDF，别用 pypdf。" >&2
  exit 1
fi

echo "assets check ok — resume.pdf / resume-en.pdf / brief.pdf 都在"
