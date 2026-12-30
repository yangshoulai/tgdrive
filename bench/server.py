"""服务端基线：真实 CLI 启动，经 HTTP 测延迟、内存与吞吐。用法：server-bench.py <数据目录> <端口> <输出json>"""
import json, os, re, statistics as st, subprocess, sys, time, urllib.request, http.cookiejar, http.client
D, PORT, OUT = sys.argv[1], int(sys.argv[2]), sys.argv[3]
BASE=f"http://127.0.0.1:{PORT}"
def mem(pid):
    out=subprocess.run(["footprint",str(pid)],capture_output=True,text=True).stdout
    m=re.search(r"Footprint: ([\d.]+) (KB|MB|GB)",out); fp=float(m[1])*{"KB":1/1024,"MB":1,"GB":1024}[m[2]] if m else None
    rss=int(subprocess.run(["ps","-o","rss=","-p",str(pid)],capture_output=True,text=True).stdout)/1024
    return {"footprint_mb":fp,"rss_mb":round(rss,1)}
def pct(v,p): v=sorted(v); return round(v[min(len(v)-1,int(len(v)*p))],2)
import atexit
res={"starts_ms":[]}
def start():
    t=time.perf_counter()
    p=subprocess.Popen([".venv-net/bin/tgdrive","--data-dir",D,"--port",str(PORT),"--static-dir","web/dist","--insecure-cookies"],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    while True:
        try:
            c=http.client.HTTPConnection("127.0.0.1",PORT,timeout=1); c.request("GET","/"); c.getresponse().read(); break
        except OSError: time.sleep(.005)
    return p,(time.perf_counter()-t)*1000
atexit.register(lambda: p.poll() is None and p.kill())
for i in range(5):
    p,ms=start(); res["starts_ms"].append(round(ms))
    if i<4: p.terminate(); p.wait()
time.sleep(2); res["idle_locked"]=mem(p.pid)
jar=http.cookiejar.CookieJar(); op=urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
def call(path,body=None,headers={}):
    r=urllib.request.Request(BASE+path,data=None if body is None else json.dumps(body).encode(),headers={"Content-Type":"application/json",**headers})
    with op.open(r,timeout=120) as f: return f.read()
s=json.loads(call("/api/auth/v1/login",{"username":"admin@example.com","password":"admin password","remember":False}))
call("/api/admin/v1/unlock",{"passphrase":"verify passphrase"},{"X-CSRF-Token":s["csrf_token"]})
time.sleep(3); res["idle_unlocked"]=mem(p.pid)
from urllib.parse import quote as q
cases={
 "首页 HTML":"/","会话查询":"/api/auth/v1/session","根目录 100 条":"/api/user/v1/list?limit=100&prefix=","5 千文件流式":f"/api/user/v1/list?stream=1&prefix={q('五千文件/')}",
 "1 万文件流式":f"/api/user/v1/list?stream=1&prefix={q('一万文件/')}","1 万文件首页 100 条":f"/api/user/v1/list?limit=100&prefix={q('一万文件/')}",
 "归档根（200 个子目录、8.5 万文件）":f"/api/user/v1/list?stream=1&prefix={q('归档/')}",
 "搜索（常见词）":f"/api/user/v1/search?limit=100&q={q('文件')}","搜索（少见词）":f"/api/user/v1/search?limit=100&q={q('文件-099999')}","搜索（无结果）":f"/api/user/v1/search?limit=100&q=zzzzqq",
 "用量统计":"/api/user/v1/usage","最近":"/api/user/v1/library?view=recent&limit=100&cursor=","相册":"/api/user/v1/library?view=photos&limit=100&cursor=",
 "影视文件夹分组":"/api/user/v1/library/folders?view=videos&collection=included&limit=120","音乐专辑":"/api/user/v1/library/albums?collection=included&limit=120"}
res["api"]={}
for n,u in cases.items():
    try:
        call(u); v=[]; t0=time.perf_counter(); size=0
        while len(v)<25 and time.perf_counter()-t0<3:
            t=time.perf_counter(); size=len(call(u)); v.append((time.perf_counter()-t)*1000)
        res["api"][n]={"p50":pct(v,.5),"p95":pct(v,.95),"n":len(v),"bytes":size}
    except Exception as e: res["api"][n]={"error":f"{e}"}
u=f"/api/user/v1/content?path={q('大文件/64m.bin')}"
v=[]
for _ in range(5):
    t=time.perf_counter()
    try: n=len(call(u)); v.append(n/1048576/(time.perf_counter()-t))
    except Exception as e: res["download_error"]=str(e); break
if v: res["download_mib_s"]=round(st.median(v))
res["after_load"]=mem(p.pid)
# 空闲 CPU：10 秒内的 CPU 时间
def cpu(): 
    a=subprocess.run(["ps","-o","time=","-p",str(p.pid)],capture_output=True,text=True).stdout.strip(); m,s=a.rsplit(":",1); return int(m.split(":")[-1])*60+float(s)
a=cpu(); time.sleep(10); res["idle_cpu_pct"]=round((cpu()-a)*10,2)
p.terminate(); 
t=time.perf_counter(); p.wait(); res["stop_ms"]=round((time.perf_counter()-t)*1000)
json.dump(res,open(OUT,"w"),ensure_ascii=False,indent=1); print(json.dumps(res,ensure_ascii=False,indent=1))
