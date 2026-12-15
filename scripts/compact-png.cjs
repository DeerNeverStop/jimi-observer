'use strict';

// Build only. Use a shared colour palette to improve PNG compression, preserving
// the alpha channel at every pixel and keeping outliers in their original colour.
// The bound applies over any background, including dark and high-contrast themes.
async function compactPng(sharp, input, width) {
  const original = width ? await sharp(input).resize({width, withoutEnlargement: true})
    .png({compressionLevel: 9, adaptiveFiltering: true}).toBuffer() : input;
  const indexed = await sharp(original).png({
    palette: true, colours: 256, compressionLevel: 9, effort: 9, dither: 0.35
  }).toBuffer();
  if (indexed.length >= original.length) return original;
  const rgba = image => sharp(image).ensureAlpha().raw().toBuffer({resolveWithObject: true});
  const [a,b] = await Promise.all([rgba(original),rgba(indexed)]);
  if (a.info.width !== b.info.width || a.info.height !== b.info.height ||
      a.info.channels !== 4 || b.info.channels !== 4) return original;
  let squared = 0, restored = false;
  for (let i = 0; i < a.data.length; i += 4) {
    const alpha = a.data[i+3];
    if (alpha !== b.data[i+3]) {
      b.data[i+3] = alpha;
      restored = true;
    }
    for (let c = 0; c < 3; c++) {
      const delta = (a.data[i+c] - b.data[i+c]) * alpha / 255;
      if (Math.abs(delta) > 12) {
        b.data[i+c] = a.data[i+c];
        restored = true;
      } else squared += delta*delta;
    }
  }
  const rms = Math.sqrt(squared / (a.info.width * a.info.height * 3));
  if (rms > 2.5) return original;
  if (!restored) return indexed;
  const bytes = await sharp(b.data, {raw: b.info}).png({compressionLevel: 9, adaptiveFiltering: false}).toBuffer();
  return bytes.length < original.length ? bytes : original;
}

module.exports = {compactPng};
