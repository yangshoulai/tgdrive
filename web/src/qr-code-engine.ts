import qrcode from "qrcode-generator";

export function encodeURL(value: string): string {
  const code = qrcode(0, "M");
  code.addData(new URL(value).href);
  code.make();
  return `data:image/svg+xml,${encodeURIComponent(code.createSvgTag({ scalable: true }))}`;
}
