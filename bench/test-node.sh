#!/bin/zsh
# 并行运行网页与抓取脚本的 Node 测试，只输出失败与总数。
D=$(mktemp -d); ls tests/test_*.cjs | xargs -P 6 -I{} sh -c 'node --test {} > '$D'/$(basename {}).log 2>&1 || echo FAIL {}'
cat $D/*.log | awk '/^(#|ℹ) pass/{p+=$3} /^(#|ℹ) fail/{f+=$3} END {print "通过",p,"失败",f}'; echo "日志 $D"
