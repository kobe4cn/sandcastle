# 统计凭据原值在给定文件和仓库日志里出现的次数（只输出次数，不输出值）。
# Counts how often credential values occur in the given files and the repo logs (prints the count only, never a value).
import glob, os, sys

repo, files = sys.argv[1], sys.argv[2:]
vals = []
for line in open(os.path.join(repo, ".sandcastle/.env")):
    if "=" in line and not line.lstrip().startswith("#"):
        v = line.split("=", 1)[1].strip().strip("\"'")
        if len(v) >= 12:
            vals.append(v)
files += glob.glob(os.path.join(repo, ".sandcastle/logs/**/*"), recursive=True)
n = 0
for f in files:
    if os.path.isfile(f):
        t = open(f, errors="ignore").read()
        n += sum(t.count(v) for v in vals)
print(n)
