/** 按桌面底色与白色按钮文字所需的对比度调整系统强调色。 */
export function accentProperties(color) {
  const names = ["--system-accent-ink-light", "--system-accent-ink-dark", "--system-accent-fill-light", "--system-accent-fill-dark"];
  if (!color || !/^#[0-9a-f]{6}$/i.test(color)) return names.map(name => [name, ""]);

  const rgbCss = rgb => `rgb(${rgb.join(" ")})`;
  function luminance(rgb) {
    const [red, green, blue] = rgb.map(channel => {
      const value = channel / 255;
      return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
    });
    return .2126 * red + .7152 * green + .0722 * blue;
  }

  function accentTone(rgb, target) {
    const toward = luminance(rgb) > target ? 0 : 255;
    let low = 0, high = 1, adjusted = rgb;
    // 沿原颜色向黑或白混合，以保留系统强调色的色相。
    for (let step = 0; step < 12; step++) {
      const mix = (low + high) / 2;
      adjusted = rgb.map(channel => Math.round(channel + (toward - channel) * mix));
      if ((luminance(adjusted) < target) === (toward === 255)) low = mix;
      else high = mix;
    }
    return rgbCss(adjusted);
  }

  const rgb = [1, 3, 5].map(offset => parseInt(color.slice(offset, offset + 2), 16));
  const brightness = luminance(rgb);
  const values = [
    brightness <= .109 ? rgbCss(rgb) : accentTone(rgb, .109),
    brightness >= .36 ? rgbCss(rgb) : accentTone(rgb, .36),
    accentTone(rgb, .134),
    accentTone(rgb, .17),
  ];
  return names.map((name, index) => [name, values[index]]);
}
