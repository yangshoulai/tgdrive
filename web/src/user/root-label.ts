/** 普通文件根目录在界面上的叫法：网页端「我的文件」，桌面端侧栏叫「全部文件」，由桌面入口启动时设置一次（同 setCoverReporter）。
 *  媒体库、收录规则等网页与桌面共用的组件显示根目录时读这里，组件里不判断是否桌面端。 */
let label = "我的文件";
export const rootLabel = () => label;
export function setRootLabel(value: string) { label = value; }
