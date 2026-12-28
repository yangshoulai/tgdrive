/**
 * 文档结构的评测资料：真实的 Word 结构（标题样式、自动编号、表格）。各章写法相同、只有数值不同，
 * 答案所在的那一段自己不提是哪个产品、哪份合同，要认得出章节、编号和表头才能找对。
 */
export const VERSION = "s1", texts = {}, sheets = {};
const esc = s => s.replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
const p = (text, style = "") => `<w:p><w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ""}</w:pPr><w:r><w:t>${esc(text)}</w:t></w:r></w:p>`;
const table = rows => `<w:tbl>${rows.map(r => `<w:tr>${r.map(c => `<w:tc>${p(String(c))}</w:tc>`).join("")}</w:tr>`).join("")}</w:tbl>`;
const ns = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const docx = body => ({
  "word/document.xml": `<w:document ${ns}><w:body>${body.join("")}</w:body></w:document>`,
  "word/styles.xml": `<w:styles ${ns}><w:style w:styleId="1"><w:name w:val="heading 1"/></w:style><w:style w:styleId="2"><w:name w:val="heading 2"/></w:style><w:style w:styleId="T"><w:name w:val="条款"/><w:pPr><w:numPr><w:numId w:val="7"/></w:numPr></w:pPr></w:style></w:styles>`,
  "word/numbering.xml": `<w:numbering ${ns}><w:abstractNum w:abstractNumId="3"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="chineseCountingThousand"/><w:lvlText w:val="第%1条"/></w:lvl></w:abstractNum><w:num w:numId="7"><w:abstractNumId w:val="3"/></w:num></w:numbering>`,
});
const products = [["破壁机 P2", 18, "1200 瓦", "每月", 60], ["电饭煲 C5", 24, "860 瓦", "每两周", 45], ["空气炸锅 F8", 12, "1500 瓦", "每次使用后", 30], ["电磁炉 I3", 36, "2100 瓦", "每周", 90], ["咖啡机 E6", 15, "1350 瓦", "每三天", 20], ["面包机 B4", 30, "710 瓦", "每十天", 75]];
const manual = products.flatMap(([name, months, watt, clean, minutes]) => [p(name, "1"),
  p("安装与摆放", "2"), p("放在平整、干燥、通风的台面上，离墙至少十厘米，不要靠近明火、水槽或其他热源。电源线不要从锋利的边缘经过，也不要压在机身下面。"),
  p(`额定功率为 ${watt}，请使用单独的带接地插座，不要与其他大功率电器共用同一个插线板。`),
  p("日常使用", "2"), p("第一次使用前先用清水擦洗接触食物的部件，晾干后空载运行一次，有轻微气味属于正常现象。运行时不要移动机身，也不要用湿手触碰插头。"),
  p(`连续运行不要超过 ${minutes} 分钟，之后需要断电冷却，机身温度降下来后再继续。`),
  p("清洁保养", "2"), p("清洁前先拔掉电源并等待冷却。机身用拧干的软布擦拭，不要直接冲水，也不要使用钢丝球、漂白剂或带颗粒的清洁剂。"),
  p(`${clean}需要做一次深度清洁，取下可拆部件用温水浸泡后刷洗，完全晾干再装回去。`),
  p("售后服务", "2"), p("请保留购买凭证。人为摔坏、进水、自行拆机、使用非原装配件造成的损坏不在免费维修范围内，寄修前请先联系客服登记。"),
  p(`自签收之日起保修 ${months} 个月，期内出现性能故障免费维修或更换。`)]);
const sites = [["城北仓库", "6.5 万元", "三个月", 45], ["滨江门店", "3.2 万元", "两个月", 60], ["西郊厂房", "9.8 万元", "六个月", 90], ["东站办公室", "4.1 万元", "一个月", 15]];
const leases = sites.flatMap(([name, rent, deposit, days]) => [p(name, "1"),
  p("租赁物的用途由双方在交接时书面确认，未经出租方同意不得改变用途，也不得改动承重结构、消防设施和公共管线。承租方装修前应提交图纸，经出租方确认后施工。"),
  p(`每月租金为 ${rent}，承租方应在每月五日前支付，逾期的按日计收万分之五的违约金。水费、电费和网络费用由承租方另行向供应单位缴纳，出租方只代收公摊部分。`),
  p(`押金按${deposit}的租金收取，退租验收合格后十个工作日内无息退还。墙面、地面和门窗的自然磨损不扣押金，人为损坏按维修的实际费用扣除并提供票据。`),
  p(`任何一方提前解约，都需要提前 ${days} 天书面通知对方，并结清已经发生的费用。没有按时通知的，按不足的天数折算租金作为补偿。`)]);
const clauses = ["本制度适用于全体正式员工和试用期员工", "上班时间为九点半到十八点半", "迟到半小时以内每月可豁免三次", "外出办事需要在系统里登记去向", "加班需要由直属主管事先批准", "加班一小时折算一点五小时调休", "调休应在半年内用完", "事假按日扣除当日工资", "病假需要提供医院开具的证明", "婚假为十三天",
  "陪产假为十五天", "丧假为三天", "哺乳期员工每天有一小时哺乳时间", "公章外借须由行政总监签字", "会议室需要提前一天预订", "访客须由员工到前台接待", "办公电脑每四年更换一次", "离开座位应锁定电脑屏幕", "门禁卡遗失应在当天挂失", "补办门禁卡收取二十元工本费"];
const goods = ["角磨机", "手电钻", "冲击钻", "电锤", "热风枪", "切割机", "抛光机", "曲线锯", "电刨", "砂光机", "打钉枪", "电动扳手", "喷漆枪", "高压水枪", "吸尘器", "空压机", "电焊机", "激光水平仪", "测距仪", "红外测温仪", "万用表", "钳形表", "液压钳", "手拉葫芦", "千斤顶", "绞盘", "梯子", "脚手架", "工作台", "工具柜"];
const stock = goods.map((name, i) => [name, `G-${310 + i * 7}`, 3 + i * 5 % 17, 40 + i * 13, 25 + i * 11, `${i % 4 + 1} 号库 ${String.fromCharCode(65 + i % 6)} 排`]);
export const docs = {
  "说明书/厨房小家电合订本.docx": docx(manual), "合同/经营场所租赁合同汇编.docx": docx(leases),
  "公司/考勤与行政管理制度.docx": docx([p("考勤与行政管理制度", "1"), ...clauses.map(c => p(c + "。" + "具体办理方式以行政部发布的通知为准，有疑问的可以向人力资源部咨询。", "T"))]),
  "仓库/工具租借价目.docx": docx([p("工具租借价目", "1"), p("以下价格自本月起执行。"), table([["名称", "编号", "在库数量", "押金", "日租金", "存放位置"], ...stock])]),
};
const cases = [
  ...products.flatMap(([name, months, watt, clean, minutes]) => [["章节", `${name}保修多久`, [name, "保修"], `保修 ${months} 个月`], ["章节", `${name}的功率是多少`, [name, "功率"], `为 ${watt}`], ["章节", `${name}能连续用多长时间`, [name, "连续运行"], `超过 ${minutes} 分钟`], ["章节", `${name}多久深度清洁一次`, [name, "深度清洁"], `${clean}需要做`]]),
  ...sites.flatMap(([name, rent, deposit, days]) => [["章节", `${name}每个月租金多少钱`, [name, "租金"], `为 ${rent}`], ["章节", `${name}的押金是几个月租金`, [name, "押金"], `按${deposit}的租金`], ["章节", `${name}提前解约要提前几天通知`, [name, "提前解约", "通知"], `提前 ${days} 天`]]),
  ...[[4, "第四条"], [7, "第七条"], [10, "第十条"], [14, "第十四条"], [17, "第十七条"], [20, "第二十条"]].map(([n, no]) => ["编号", `考勤制度${no}是怎么规定的`, ["考勤", no], clauses[n - 1], no]),
  ...[3, 9, 14, 18, 22, 27].map(i => ["表格", `租一天${goods[i]}多少钱`, [goods[i], "日租金"], `${goods[i]}\t${stock[i][1]}\t`, "日租金"]),
];
export const questions = cases.map(([group, question, terms, ...proof]) => ({ group, question, terms, proof: [{ key: Object.keys(docs)[group === "编号" ? 2 : group === "表格" ? 3 : question.includes("租金") || question.includes("押金") || question.includes("解约") ? 1 : 0], test: text => proof.every(x => text.includes(x)) }] }));
