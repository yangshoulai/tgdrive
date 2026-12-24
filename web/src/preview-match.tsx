/** 识别位置按原图归一化，跟随图片的缩放、旋转和 PDF 页面尺寸。 */
export type MatchRect = { x:number; y:number; w:number; h:number };
export function PreviewMatch({ rect }: { rect:MatchRect }) {
  const {x,y,w,h}=rect;
  if (![x,y,w,h].every(n=>Number.isFinite(n) && n>=0 && n<=1) || !w || !h) return null;
  return <span aria-hidden="true" className="preview-ocr-match" style={{left:x*100+"%",top:y*100+"%",width:Math.min(w,1-x)*100+"%",height:Math.min(h,1-y)*100+"%"}}/>;
}
