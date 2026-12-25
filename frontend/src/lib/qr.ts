const MAX_QR_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_DECODE_DIMENSION = 1800;

export async function makeQrDataUrl(text: string, size = 512) {
  const { default: QRCode } = await import('qrcode');
  return QRCode.toDataURL(text, {
    width: size,
    margin: 2,
    errorCorrectionLevel: 'M',
    color: {
      dark: '#0B0B0E',
      light: '#FFFFFF',
    },
  });
}

function loadImage(file: File) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('This image could not be opened.'));
    };
    image.src = url;
  });
}

export async function decodeQrImageFile(file: File) {
  if (!file.type.startsWith('image/')) {
    throw new Error('Choose an image file containing a QR code.');
  }
  if (file.size > MAX_QR_IMAGE_BYTES) {
    throw new Error('That image is too large. Choose an image under 10 MB.');
  }
  const image = await loadImage(file);
  const width = image.naturalWidth || image.width;
  const height = image.naturalHeight || image.height;
  if (!width || !height) {
    throw new Error('This image could not be read.');
  }
  const scale = Math.min(1, MAX_DECODE_DIMENSION / Math.max(width, height));
  const targetWidth = Math.max(1, Math.round(width * scale));
  const targetHeight = Math.max(1, Math.round(height * scale));

  const canvas = document.createElement('canvas');
  const attemptWithDecoder = async (drawWidth: number, drawHeight: number) => {
    const { default: jsQR } = await import('jsqr');
    canvas.width = drawWidth;
    canvas.height = drawHeight;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    context.imageSmoothingEnabled = false;
    context.drawImage(image, 0, 0, drawWidth, drawHeight);
    const pixels = context.getImageData(0, 0, drawWidth, drawHeight);
    const result = jsQR(pixels.data, drawWidth, drawHeight, {
      inversionAttempts: 'attemptBoth',
    });
    return result?.data ?? null;
  };

  const primary = await attemptWithDecoder(targetWidth, targetHeight);
  if (primary) return primary;
  if (scale < 1) {
    const full = await attemptWithDecoder(width, height);
    if (full) return full;
  }
  throw new Error('No QR code was found in that image.');
}
