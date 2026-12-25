import type { jsPDF } from 'jspdf';
import { tokenLogoDataUrl } from '../components/TokenLogo';

async function loadPdfTools() {
  const [{ jsPDF: JsPdf }, { default: autoTable }] = await Promise.all([
    import('jspdf'),
    import('jspdf-autotable'),
  ]);
  return { jsPDF: JsPdf, autoTable };
}

export type StatementDocumentRow = {
  date: string;
  direction: string;
  kind: string;
  asset: string;
  amount: string;
  fee: string;
  total: string;
  status: string;
  identityType: string;
  credential: string;
  txHash: string;
  depositId: string;
};

export type StatementSummaryRow = {
  asset: string;
  sent: string;
  received: string;
};

export type StatementData = {
  walletAddress: string;
  filterSummary: string;
  generatedAt: Date;
  rows: StatementDocumentRow[];
  summary: StatementSummaryRow[];
};

export type ReceiptLine = {
  label: string;
  value: string;
  mono?: boolean;
};

export type ReceiptData = {
  overline: string;
  amount: string;
  subtitle: string;
  symbol: string;
  status: string;
  lines: ReceiptLine[];
  txHash: string;
  network: string;
  generatedAt: Date;
};

export function networkDisplayName(network: string) {
  switch (network) {
    case 'public':
      return 'Stellar Mainnet';
    case 'testnet':
      return 'Stellar Testnet';
    case 'futurenet':
      return 'Stellar Futurenet';
    case 'local':
      return 'Stellar Local';
    default:
      return 'Stellar';
  }
}

function csvCell(value: string) {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export function buildStatementCsv(data: StatementData) {
  const header = [
    'Date (UTC)',
    'Direction',
    'Type',
    'Asset',
    'Amount',
    'Fee',
    'Total',
    'Status',
    'Identity type',
    'Credential',
    'Transaction hash',
    'Deposit ID',
  ];
  const rows = data.rows.map((row) =>
    [
      row.date,
      row.direction,
      row.kind,
      row.asset,
      row.amount,
      row.fee,
      row.total,
      row.status,
      row.identityType,
      row.credential,
      row.txHash,
      row.depositId,
    ]
      .map(csvCell)
      .join(','),
  );
  return [header.map(csvCell).join(','), ...rows].join('\r\n');
}

export function downloadStatementCsv(data: StatementData, filename: string) {
  const blob = new Blob([`\uFEFF${buildStatementCsv(data)}`], {
    type: 'text/csv;charset=utf-8',
  });
  triggerDownload(blob, filename);
}

function formatUtcCompact(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value || '—';
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(
    date.getUTCDate(),
  )} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
}

function formatGenerated(date: Date) {
  return new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

function shortHash(value: string, lead = 8, tail = 6) {
  const clean = value.trim();
  if (clean.length <= lead + tail + 1) return clean || '—';
  return `${clean.slice(0, lead)}…${clean.slice(-tail)}`;
}

function drawRoundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
) {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

function loadImage(url: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Could not render image.'));
    image.src = url;
  });
}

async function tokenLogoPng(symbol: string, size = 160) {
  const image = await loadImage(tokenLogoDataUrl(symbol, size));
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  ctx.drawImage(image, 0, 0, size, size);
  return canvas.toDataURL('image/png');
}

let brandLogoPngPromise: Promise<string> | null = null;

function brandLogoPng(size = 128) {
  if (!brandLogoPngPromise) {
    brandLogoPngPromise = (async () => {
      const image = await loadImage('/handlepay-logo.png?v=2');
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Could not render brand logo.');
      ctx.drawImage(image, 0, 0, size, size);
      return canvas.toDataURL('image/png');
    })().catch((error) => {
      brandLogoPngPromise = null;
      throw error;
    });
  }
  return brandLogoPngPromise;
}

function fitCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
) {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let trimmed = text;
  while (trimmed.length > 1 && ctx.measureText(`${trimmed}…`).width > maxWidth) {
    trimmed = trimmed.slice(0, -1);
  }
  return `${trimmed}…`;
}

function drawReceiptChip(
  ctx: CanvasRenderingContext2D,
  text: string,
  centerX: number,
  y: number,
) {
  ctx.font = '600 13px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  const width = ctx.measureText(text).width + 32;
  const height = 30;
  ctx.fillStyle = '#0B0B0E';
  drawRoundRect(ctx, centerX - width / 2, y, width, height, 15);
  ctx.fill();
  ctx.fillStyle = '#FFFFFF';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, centerX, y + height / 2 + 0.5);
}

async function renderReceiptCanvas(data: ReceiptData) {
  const width = 1200;
  const height = 820;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not create receipt canvas.');

  ctx.fillStyle = '#F3F3F0';
  ctx.fillRect(0, 0, width, height);

  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.10)';
  ctx.shadowBlur = 36;
  ctx.shadowOffsetY = 14;
  ctx.fillStyle = '#FFFFFF';
  drawRoundRect(ctx, 44, 44, 1112, 732, 32);
  ctx.fill();
  ctx.restore();
  ctx.strokeStyle = '#E7E7E2';
  ctx.lineWidth = 1.5;
  drawRoundRect(ctx, 44, 44, 1112, 732, 32);
  ctx.stroke();

  try {
    const brandLogo = await loadImage('/handlepay-logo.png?v=2');
    ctx.drawImage(brandLogo, 84, 82, 46, 46);
  } catch {
    ctx.fillStyle = '#0B0B0E';
    drawRoundRect(ctx, 84, 82, 46, 46, 13);
    ctx.fill();
    ctx.fillStyle = '#FFFFFF';
    ctx.font = '700 25px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('H', 107, 106);
  }
  ctx.textBaseline = 'middle';

  ctx.fillStyle = '#0B0B0E';
  ctx.font = '700 28px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('handlepay', 146, 106);
  const brandWidth = ctx.measureText('handlepay').width;
  ctx.fillStyle = '#0B0B0E';
  ctx.fillText('.', 146 + brandWidth, 106);

  ctx.textAlign = 'right';
  ctx.fillStyle = '#7A7A82';
  ctx.font = '600 13px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.fillText('PAYMENT RECEIPT', 1116, 96);
  ctx.fillStyle = '#9B9BA3';
  ctx.font = '500 12px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.fillText(data.network, 1116, 116);

  ctx.strokeStyle = '#EDEDE9';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(84, 154);
  ctx.lineTo(1116, 154);
  ctx.stroke();

  try {
    const logo = await loadImage(tokenLogoDataUrl(data.symbol, 160));
    ctx.drawImage(logo, width / 2 - 37, 186, 74, 74);
  } catch {
    // Receipt remains valid without the token mark.
  }

  ctx.fillStyle = '#7A7A82';
  ctx.textAlign = 'center';
  ctx.font = '600 12px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.fillText(data.overline, width / 2, 286);

  ctx.fillStyle = '#0B0B0E';
  ctx.font = '700 54px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.fillText(fitCanvasText(ctx, data.amount, 920), width / 2, 346);

  ctx.fillStyle = '#5F5F68';
  ctx.font = '500 17px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.fillText(fitCanvasText(ctx, data.subtitle, 940), width / 2, 386);

  drawReceiptChip(ctx, data.status, width / 2, 408);

  const visibleLines = data.lines.slice(0, 6);
  const columns = 2;
  const cellGap = 20;
  const cellWidth = (1032 - cellGap) / columns;
  const cellHeight = 76;
  const gridStartY = 462;
  visibleLines.forEach((line, index) => {
    const column = index % columns;
    const row = Math.floor(index / columns);
    const x = 84 + column * (cellWidth + cellGap);
    const y = gridStartY + row * (cellHeight + 16);
    ctx.fillStyle = '#F7F7F4';
    drawRoundRect(ctx, x, y, cellWidth, cellHeight, 14);
    ctx.fill();

    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#8A8A92';
    ctx.font = '600 10.5px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillText(line.label.toUpperCase(), x + 18, y + 25);

    const longValue = line.value.length > 38 || line.mono;
    ctx.fillStyle = '#111114';
    ctx.font = line.mono
      ? `${longValue ? '500 12px' : '500 15px'} ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`
      : `600 ${longValue ? '15px' : '17px'} system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
    ctx.fillText(
      fitCanvasText(ctx, line.value || '—', cellWidth - 36),
      x + 18,
      y + 51,
    );
  });

  ctx.strokeStyle = '#EDEDE9';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(84, 710);
  ctx.lineTo(1116, 710);
  ctx.stroke();

  ctx.fillStyle = '#8A8A92';
  ctx.font = '500 12px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('Generated by HandlePay · Non-custodial identity payments on Stellar', 84, 742);
  ctx.textAlign = 'right';
  ctx.fillText(formatGenerated(data.generatedAt), 1116, 742);

  return canvas;
}

async function buildReceiptPngFile(data: ReceiptData, filename: string) {
  const canvas = await renderReceiptCanvas(data);
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((result) => {
      if (result) resolve(result);
      else reject(new Error('Could not create receipt image.'));
    }, 'image/png');
  });
  return new File([blob], filename, { type: 'image/png' });
}

export async function downloadReceiptPng(data: ReceiptData, filename: string) {
  const file = await buildReceiptPngFile(data, filename);
  triggerDownload(file, filename);
}

export async function shareReceiptPng(
  data: ReceiptData,
  filename: string,
  shareTitle: string,
  shareText: string,
) {
  const file = await buildReceiptPngFile(data, filename);
  const navigatorWithShare = navigator as Navigator & {
    canShare?: (payload: ShareData) => boolean;
  };
  if (
    typeof navigatorWithShare.share === 'function' &&
    (!navigatorWithShare.canShare || navigatorWithShare.canShare({ files: [file] }))
  ) {
    try {
      await navigatorWithShare.share({ files: [file], title: shareTitle, text: shareText });
      return 'shared' as const;
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        return 'cancelled' as const;
      }
      throw error;
    }
  }
  triggerDownload(file, filename);
  return 'downloaded' as const;
}

function drawPdfBrand(doc: jsPDF, x: number, y: number, logoPng?: string) {
  if (logoPng) {
    doc.addImage(logoPng, 'PNG', x, y, 26, 26);
    return;
  }
  doc.setFillColor(11, 11, 14);
  doc.roundedRect(x, y, 26, 26, 7, 7, 'F');
  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(13);
  doc.text('H', x + 13, y + 17.5, { align: 'center' });
}

async function pdfBrandLogo() {
  try {
    return await brandLogoPng(128);
  } catch {
    return '';
  }
}

export async function downloadReceiptPdf(data: ReceiptData, filename: string) {
  const { jsPDF: JsPdf } = await loadPdfTools();
  const doc = new JsPdf({ orientation: 'portrait', unit: 'pt', format: 'letter' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 48;
  const contentWidth = pageWidth - margin * 2;

  drawPdfBrand(doc, margin, 44, await pdfBrandLogo());
  doc.setTextColor(11, 11, 14);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(18);
  doc.text('handlepay.', margin + 36, 62);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.setTextColor(122, 122, 130);
  doc.text('PAYMENT RECEIPT', pageWidth - margin, 54, { align: 'right' });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.text(data.network, pageWidth - margin, 67, { align: 'right' });

  doc.setDrawColor(237, 237, 233);
  doc.setLineWidth(1);
  doc.line(margin, 86, pageWidth - margin, 86);

  doc.setTextColor(122, 122, 130);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.text(data.overline, pageWidth / 2, 116, { align: 'center' });

  try {
    const logoPng = await tokenLogoPng(data.symbol, 160);
    if (logoPng) doc.addImage(logoPng, 'PNG', pageWidth / 2 - 22, 128, 44, 44);
  } catch {
    // Token mark is optional in the PDF.
  }

  doc.setTextColor(11, 11, 14);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(28);
  doc.text(data.amount, pageWidth / 2, 208, { align: 'center', maxWidth: contentWidth });

  doc.setTextColor(95, 95, 104);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10.5);
  const subtitleLines = doc.splitTextToSize(data.subtitle, contentWidth - 60);
  doc.text(subtitleLines.slice(0, 2), pageWidth / 2, 228, { align: 'center' });

  const statusWidth = Math.max(64, doc.getTextWidth(data.status) + 28);
  const statusY = 242;
  doc.setFillColor(11, 11, 14);
  doc.roundedRect(pageWidth / 2 - statusWidth / 2, statusY, statusWidth, 22, 11, 11, 'F');
  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.text(data.status, pageWidth / 2, statusY + 14.5, { align: 'center' });

  const preparedLines = data.lines.slice(0, 7).map((line) => {
    const longValue = line.value.length > 42 || line.mono;
    const fontSize = line.value.length > 90 ? 7 : longValue ? 8.5 : 10.5;
    doc.setFont(line.mono ? 'courier' : 'helvetica', line.mono ? 'normal' : 'bold');
    doc.setFontSize(fontSize);
    const wrapped = doc.splitTextToSize(line.value || '—', contentWidth - 36).slice(0, 2);
    return {
      label: line.label,
      mono: Boolean(line.mono),
      fontSize,
      wrapped,
      height: 28 + wrapped.length * (fontSize + 3),
    };
  });
  const containerHeight =
    16 + preparedLines.reduce((total, line) => total + line.height, 0);
  const containerY = 286;
  doc.setFillColor(247, 247, 244);
  doc.roundedRect(margin, containerY, contentWidth, containerHeight, 12, 12, 'F');

  let cursorY = containerY + 16;
  preparedLines.forEach((line, index) => {
    if (index > 0) {
      doc.setDrawColor(232, 232, 228);
      doc.setLineWidth(0.6);
      doc.line(margin + 18, cursorY, pageWidth - margin - 18, cursorY);
      cursorY += 12;
    }
    doc.setTextColor(138, 138, 146);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.5);
    doc.text(line.label.toUpperCase(), margin + 18, cursorY + 10);
    doc.setTextColor(17, 17, 20);
    doc.setFont(line.mono ? 'courier' : 'helvetica', line.mono ? 'normal' : 'bold');
    doc.setFontSize(line.fontSize);
    doc.text(line.wrapped, margin + 18, cursorY + 24);
    cursorY += line.height;
  });

  doc.setDrawColor(237, 237, 233);
  doc.setLineWidth(1);
  doc.line(margin, pageHeight - 52, pageWidth - margin, pageHeight - 52);
  doc.setTextColor(138, 138, 146);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.text('Generated by HandlePay · Non-custodial identity payments on Stellar', margin, pageHeight - 34);
  doc.text(formatGenerated(data.generatedAt), pageWidth - margin, pageHeight - 34, {
    align: 'right',
  });
  doc.save(filename);
}

function shortPdfValue(value: string, lead: number, tail: number) {
  return value ? shortHash(value, lead, tail) : '—';
}

export async function downloadStatementPdf(
  data: StatementData,
  filename: string,
  password?: string,
) {
  const { jsPDF: JsPdf, autoTable } = await loadPdfTools();
  const cleanPassword = password?.trim() ?? '';
  const doc = new JsPdf({
    orientation: 'landscape',
    unit: 'pt',
    format: 'a4',
    encryption: cleanPassword
      ? {
          userPassword: cleanPassword,
          ownerPassword: cleanPassword,
          userPermissions: ['print'],
        }
      : undefined,
  });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 36;
  const contentWidth = pageWidth - margin * 2;

  drawPdfBrand(doc, margin, 26, await pdfBrandLogo());
  doc.setTextColor(11, 11, 14);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(15);
  doc.text('handlepay.', margin + 34, 42);

  doc.setTextColor(122, 122, 130);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.text('ACCOUNT STATEMENT', pageWidth - margin, 34, { align: 'right' });
  doc.setTextColor(138, 138, 146);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.text(`Generated ${formatGenerated(data.generatedAt)}`, pageWidth - margin, 46, {
    align: 'right',
  });

  doc.setTextColor(11, 11, 14);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(20);
  doc.text('Account statement', margin, 88);
  doc.setTextColor(95, 95, 104);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.text(data.filterSummary, margin, 106);
  if (data.walletAddress) {
    doc.setFont('courier', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(122, 122, 130);
    doc.text(`Wallet: ${data.walletAddress}`, margin, 120);
  }

  let cursorY = 142;
  if (data.summary.length) {
    doc.setTextColor(138, 138, 146);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.5);
    doc.text('SUMMARY BY ASSET', margin, cursorY);
    cursorY += 8;
    const boxWidth = (contentWidth - 30) / 4;
    const boxHeight = 42;
    data.summary.slice(0, 8).forEach((entry, index) => {
      const column = index % 4;
      const row = Math.floor(index / 4);
      const x = margin + column * (boxWidth + 10);
      const y = cursorY + row * (boxHeight + 10);
      doc.setFillColor(247, 247, 244);
      doc.roundedRect(x, y, boxWidth, boxHeight, 8, 8, 'F');
      doc.setTextColor(11, 11, 14);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9);
      doc.text(entry.asset, x + 12, y + 16);
      doc.setTextColor(95, 95, 104);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.5);
      doc.text(`Sent ${entry.sent}`, x + 12, y + 30);
      doc.text(`Received ${entry.received}`, x + boxWidth - 12, y + 30, {
        align: 'right',
      });
    });
    const summaryRows = Math.ceil(Math.min(data.summary.length, 8) / 4);
    cursorY += summaryRows * (boxHeight + 10) + 8;
  }

  const body = data.rows.map((row) => [
    formatUtcCompact(row.date),
    row.direction,
    row.kind,
    row.asset,
    row.amount,
    row.fee || '—',
    row.total || row.amount,
    row.status,
    row.identityType || '—',
    row.credential || '—',
    shortPdfValue(row.txHash, 8, 6),
    shortPdfValue(row.depositId, 6, 5),
  ]);

  autoTable(doc, {
    startY: cursorY,
    margin: { top: 52, right: margin, bottom: 42, left: margin },
    tableWidth: contentWidth,
    head: [
      [
        'Date (UTC)',
        'Direction',
        'Type',
        'Asset',
        'Amount',
        'Fee',
        'Total',
        'Status',
        'Identity',
        'Credential',
        'Transaction',
        'Deposit',
      ],
    ],
    body,
    styles: {
      font: 'helvetica',
      fontSize: 7.1,
      cellPadding: { top: 5, bottom: 5, left: 4, right: 4 },
      textColor: [30, 30, 34],
      lineColor: [234, 234, 230],
      lineWidth: 0.35,
      overflow: 'linebreak',
      valign: 'middle',
    },
    headStyles: {
      fillColor: [17, 17, 20],
      textColor: [255, 255, 255],
      fontStyle: 'bold',
      fontSize: 6.8,
      cellPadding: { top: 6, bottom: 6, left: 4, right: 4 },
    },
    alternateRowStyles: {
      fillColor: [249, 249, 247],
    },
    columnStyles: {
      0: { cellWidth: 78 },
      1: { cellWidth: 46 },
      2: { cellWidth: 62 },
      3: { cellWidth: 38 },
      4: { cellWidth: 58, halign: 'right' },
      5: { cellWidth: 44, halign: 'right' },
      6: { cellWidth: 58, halign: 'right' },
      7: { cellWidth: 48 },
      8: { cellWidth: 52 },
      9: { cellWidth: 96 },
      10: { cellWidth: 102, font: 'courier', fontSize: 6.4 },
      11: { cellWidth: 46, font: 'courier', fontSize: 6.4 },
    },
  });

  const pageCount = doc.getNumberOfPages();
  for (let page = 1; page <= pageCount; page += 1) {
    doc.setPage(page);
    if (page > 1) {
      doc.setTextColor(122, 122, 130);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.5);
      doc.text('HandlePay · Account statement (continued)', margin, 28);
    }
    doc.setDrawColor(237, 237, 233);
    doc.setLineWidth(0.6);
    doc.line(margin, pageHeight - 30, pageWidth - margin, pageHeight - 30);
    doc.setTextColor(138, 138, 146);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.text('HandlePay · Non-custodial identity payments on Stellar', margin, pageHeight - 17);
    doc.text(`Page ${page} of ${pageCount}`, pageWidth - margin, pageHeight - 17, {
      align: 'right',
    });
  }
  doc.save(filename);
}
