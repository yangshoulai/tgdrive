// node --test 的子进程用标准输出向主进程回报结果，普通日志混在里面，其中的中文偶尔会被当成回报数据，让整个文件误报失败
//（nodejs/node#64061、#66164，Node 22 没有修复）。测试期间的日志改走标准错误；用 --import 载入，测试进程会继承。
console.log = console.info = console.debug = console.error;
