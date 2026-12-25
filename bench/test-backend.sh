#!/bin/zsh
# 按文件并行运行后端测试（6 路），只输出失败与总数。
D=$(mktemp -d); ls tests/test_*.py | sed 's|tests/||;s|\.py||' | xargs -P 6 -I{} sh -c ".venv-net/bin/python -m unittest tests.{} > $D/{}.log 2>&1 || echo FAIL {}"
grep -hE "^Ran " $D/*.log | awk '{s+=$2} END {print "合计",s}'; grep -hE "^(FAIL|ERROR): " $D/*.log; echo "日志 $D"
