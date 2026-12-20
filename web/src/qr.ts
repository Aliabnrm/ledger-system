export function requestLink(id: string) {
  return location.origin + '/ui/#pay=' + id;
}

export function readLink(value: string) {
  const id = value.trim().split('#pay=')[1];
  if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
    || requestLink(id) !== value.trim()) throw new Error('Use a payment request link from this Ledger site.');
  return id;
}

export async function decodeImage(file: File) {
  if (!['image/png','image/jpeg','image/webp'].includes(file.type) || file.size > 5_000_000) {
    throw new Error('Choose a PNG, JPEG or WebP image under 5 MB.');
  }
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Image processing is unavailable.');
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const { default: decode } = await import('jsqr');
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
    const code = decode(pixels.data, pixels.width, pixels.height);
    if (!code) throw new Error('No QR code found. Try a clearer image.');
    return readLink(code.data);
  } finally { bitmap.close(); }
}
