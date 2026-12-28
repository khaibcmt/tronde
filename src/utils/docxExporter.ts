import JSZip from 'jszip';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

// Cấu hình worker cho pdfjs-dist (bản modern) để render trang 1 của mẫu
// phiếu PDF. Dùng worker đóng gói sẵn trong bundle (không phụ thuộc CDN
// unpkg như bản legacy bên pdfParser) để chạy được cả khi mạng ngoài
// chập chờn. Không có worker này, pdfjs báo "No GlobalWorkerOptions
// .workerSrc specified" và mọi mẫu phiếu PDF đều tải thất bại.
try {
  const pdfOpts = pdfjsLib as unknown as {
    GlobalWorkerOptions?: { workerSrc?: string };
  };
  if (
    typeof window !== 'undefined' &&
    pdfOpts.GlobalWorkerOptions &&
    !pdfOpts.GlobalWorkerOptions.workerSrc
  ) {
    pdfOpts.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
  }
} catch {
  // Bỏ qua nếu môi trường không cho phép gán worker; lỗi sẽ được báo rõ khi render.
}
import {
  ExamImageAttachment,
  ExamQuestion,
  InlineImagePlacement,
  OptionPart1,
  PhieuQMSelectionCode,
  ShuffleConfig,
  ShuffledVariant,
} from '../types/exam';
import {
  buildRichScientificRunsAndMathXml,
  buildStructuredStemTableXml,
  parseSvgIntrinsicSize,
  sanitizeSpecialCharsToUtf8,
} from './scientificExamProcessor';
import {
  enforceStrictFourOptionsPart1,
  enforceStrictFourSubItemsPart2,
  healHollowedContextGaps,
} from './docxParser';
import { buildCV7991MatrixAndSpecification } from './matrixSpecCv7991';
import {
  exportGradingExcelXlsx,
  generateMasterMultiQrCode,
  generateTripleGradingQrSet,
  MAX_CODES_PER_SINGLE_QR,
} from './shuffleEngine';
import {
  PHIEU_KHXH_BASE64,
  PHIEU_KHTN_BASE64,
  PHIEU_NGOAINGU_BASE64,
  PHIEU_TOAN_BASE64,
} from './phieuQmBase64Assets';

function escapeXml(unsafe: string): string {
  return sanitizeSpecialCharsToUtf8(unsafe || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function dataUrlToUint8Array(dataUrl: string): Uint8Array {
  const commaIdx = dataUrl.indexOf(',');
  const header = commaIdx >= 0 ? dataUrl.slice(0, commaIdx) : '';
  const payload = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;

  if (/;base64/i.test(header)) {
    const binary = atob(payload.trim());
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  // Hỗ trợ chuỗi data:image/svg+xml;utf8,<svg...> hoặc URI-encoded
  try {
    return new TextEncoder().encode(decodeURIComponent(payload));
  } catch {
    return new TextEncoder().encode(payload);
  }
}

/**
 * ============================================================================
 * KHO MẪU PHIẾU TRẢ LỜI TRẮC NGHIỆM ĐA NĂNG (MẶC ĐỊNH THEO MÔN + TÙY CHỌN MỞ RỘNG + TẢI LÊN TÙY Ý)
 * - Bao gồm 4 mẫu phiếu mặc định theo môn học (nạp tức thì 0.01s từ Base64)
 * - Bổ sung 5 mẫu phiếu chuyên dụng mới (40-0-0, 0-0-10, 40-16-12, 30-20-00, 40-8-6)
 * - Hỗ trợ giáo viên tự tải phiếu riêng (.jpg, .png, .pdf)
 * ============================================================================
 */
export interface PhieuQM2025Info {
  groupCode: Exclude<PhieuQMSelectionCode, 'AUTO'>;
  groupName: string;
  subjectsLabel: string;
  structureDesc: string;
  standardFileName: string;
  assetPath: string;
  publicUrl: string;
  fallbackUrl: string;
  isPdfSource?: boolean;
  sizeLabel?: string;
  widthPx: number;
  heightPx: number;
  widthEmu: number;
  heightEmu: number;
}

export const ALL_PHIEU_QM_2025_TEMPLATES: PhieuQM2025Info[] = [
  {
    groupCode: 'TOAN',
    groupName: 'Môn Toán (Mặc định)',
    subjectsLabel: 'Toán học',
    structureDesc: 'Phần I: 12 câu | Phần II: 4 câu | Phần III: 6 câu',
    standardFileName: 'phieu_toan.jpg',
    assetPath: 'assets/phieu_toan.jpg',
    publicUrl: PHIEU_TOAN_BASE64,
    fallbackUrl: PHIEU_TOAN_BASE64,
    sizeLabel: '16.5×8.2cm',
    widthPx: 624,
    heightPx: 310,
    widthEmu: 5943600, // 16.5 cm chuẩn khít lề A4
    heightEmu: 2952750, // ~8.2 cm chuẩn tỷ lệ gốc QM 2025
  },
  {
    groupCode: 'KHTN_DIA',
    groupName: 'Nhóm KHTN & Địa (Mặc định)',
    subjectsLabel: 'Sinh học, Vật lí, Hóa học, Địa lí',
    structureDesc: 'Phần I: 18 câu | Phần II: 4 câu | Phần III: 6 câu',
    standardFileName: 'phieu_khtn.jpg',
    assetPath: 'assets/phieu_khtn.jpg',
    publicUrl: PHIEU_KHTN_BASE64,
    fallbackUrl: PHIEU_KHTN_BASE64,
    sizeLabel: '16.5×8.2cm',
    widthPx: 624,
    heightPx: 310,
    widthEmu: 5943600,
    heightEmu: 2952750,
  },
  {
    groupCode: 'NGOAI_NGU',
    groupName: 'Môn Ngoại ngữ (Mặc định)',
    subjectsLabel: 'Tiếng Anh, Ngoại ngữ khác',
    structureDesc: 'Phần I: 40 câu trắc nghiệm 4 lựa chọn',
    standardFileName: 'phieu_ngoaingu.jpg',
    assetPath: 'assets/phieu_ngoaingu.jpg',
    publicUrl: PHIEU_NGOAINGU_BASE64,
    fallbackUrl: PHIEU_NGOAINGU_BASE64,
    sizeLabel: '16.5×8.2cm',
    widthPx: 624,
    heightPx: 310,
    widthEmu: 5943600,
    heightEmu: 2952750,
  },
  {
    groupCode: 'KHXH_CN_TIN',
    groupName: 'Nhóm KHXH, CN, Tin (Mặc định)',
    subjectsLabel: 'Lịch sử, Tin học, Công nghệ, GD Kinh tế & Pháp luật',
    structureDesc: 'Phần I: 24 câu | Phần II: 6 câu (Không có Phần III)',
    standardFileName: 'phieu_khxh.jpg',
    assetPath: 'assets/phieu_khxh.jpg',
    publicUrl: PHIEU_KHXH_BASE64,
    fallbackUrl: PHIEU_KHXH_BASE64,
    sizeLabel: '16.5×8.2cm',
    widthPx: 624,
    heightPx: 310,
    widthEmu: 5943600,
    heightEmu: 2952750,
  },
  {
    groupCode: 'QM_40_0_0',
    groupName: 'Phiếu A4-40-Ngang (40-0-0)',
    subjectsLabel: 'Đề 40 câu Trắc nghiệm 4 lựa chọn (Có khung Lời phê & Điểm)',
    structureDesc: 'Phần I: 40 câu A, B, C, D | Khung Lời phê GV & Phụ huynh',
    standardFileName: 'phieu_qm_40_0_0.jpg',
    assetPath: '/assets/aistudio/QM-__40_-_0_-_0_7adbcf30.jpg',
    publicUrl: '/assets/aistudio/QM-__40_-_0_-_0_7adbcf30.jpg',
    fallbackUrl: PHIEU_NGOAINGU_BASE64,
    sizeLabel: '16.5×11.6cm',
    widthPx: 624,
    heightPx: 440,
    widthEmu: 5943600,
    heightEmu: 4180000,
  },
  {
    groupCode: 'QM_0_0_10',
    groupName: 'Phiếu Ôn Tập - TL Ngắn (0-0-10)',
    subjectsLabel: 'Kiểm tra ôn tập / Chuyên đề Trả lời ngắn (10 câu)',
    structureDesc: 'Phần III: 10 câu trả lời ngắn (0 - 0 - 10)',
    standardFileName: 'phieu_qm_0_0_10.jpg',
    assetPath: '/assets/aistudio/QM_0-0-10_b6b9c5d5.jpg',
    publicUrl: '/assets/aistudio/QM_0-0-10_b6b9c5d5.jpg',
    fallbackUrl: PHIEU_TOAN_BASE64,
    sizeLabel: '16.5×5.7cm',
    widthPx: 624,
    heightPx: 216,
    widthEmu: 5943600,
    heightEmu: 2052000,
  },
  {
    groupCode: 'QM_40_8_6',
    groupName: 'Phiếu QM 2025 - CV 1239 (40-8-6)',
    subjectsLabel: 'Đề tổng hợp Công văn 1239 (Có cả Trắc nghiệm & Tự luận)',
    structureDesc: 'Phần I: 40 câu | Phần II: 8 câu | Phần III: 6 câu',
    standardFileName: 'phieu_qm_40_8_6.png',
    assetPath: '/assets/aistudio/QM_2025_40-8-6_420f9135.pdf',
    publicUrl: '/assets/aistudio/QM_2025_40-8-6_420f9135.pdf',
    fallbackUrl: PHIEU_KHTN_BASE64,
    isPdfSource: true,
    sizeLabel: '16.5×23.3cm (A4)',
    widthPx: 624,
    heightPx: 880,
    widthEmu: 5943600,
    heightEmu: 8390000,
  },
  {
    groupCode: 'QM_40_16_12',
    groupName: 'Phiếu QM 2025 - CV 1239 (40-16-12)',
    subjectsLabel: 'Đề chuẩn Công văn 1239 mở rộng (Tối đa 40-16-12 câu)',
    structureDesc: 'Phần I: 40 câu | Phần II: 16 câu | Phần III: 12 câu',
    standardFileName: 'phieu_qm_40_16_12.png',
    assetPath: '/assets/aistudio/QM_-_40_16_12_9dc0a0eb.pdf',
    publicUrl: '/assets/aistudio/QM_-_40_16_12_9dc0a0eb.pdf',
    fallbackUrl: PHIEU_KHTN_BASE64,
    isPdfSource: true,
    sizeLabel: '16.5×23.3cm (A4)',
    widthPx: 624,
    heightPx: 880,
    widthEmu: 5943600,
    heightEmu: 8390000,
  },
  {
    groupCode: 'QM_30_20_0',
    groupName: 'Phiếu QM 2025 - HSG (30-20-00)',
    subjectsLabel: 'Đề thi Học Sinh Giỏi / Chuyên đề nâng cao (30-20-00)',
    structureDesc: 'Phần I: 30 câu | Phần II: 20 câu | Khung tự luận dòng kẻ',
    standardFileName: 'phieu_qm_30_20_0.png',
    assetPath: '/assets/aistudio/QM_30-20-00_7aa43b25.pdf',
    publicUrl: '/assets/aistudio/QM_30-20-00_7aa43b25.pdf',
    fallbackUrl: PHIEU_KHTN_BASE64,
    isPdfSource: true,
    sizeLabel: '16.5×23.3cm (A4)',
    widthPx: 624,
    heightPx: 880,
    widthEmu: 5943600,
    heightEmu: 8390000,
  },
  {
    groupCode: 'UNT_18_4_6',
    groupName: 'Phiếu UnT 18.4.6 (KHTN & Địa - 2 Forms/A4)',
    subjectsLabel: 'UnT Labs - Môn Sinh, Lý, Hóa, Địa (18 câu P1 + 4 câu P2 + 6 câu P3)',
    structureDesc: 'Phần I: 18 câu | Phần II: 4 câu | Phần III: 6 câu (2 phiếu/A4)',
    standardFileName: 'phieu_unt_18_4_6.png',
    assetPath: '/assets/aistudio/UnT_18.4.6_ABCD_2_Forms_ca4ec7d4.pdf',
    publicUrl: '/assets/aistudio/UnT_18.4.6_ABCD_2_Forms_ca4ec7d4.pdf',
    fallbackUrl: PHIEU_KHTN_BASE64,
    isPdfSource: true,
    sizeLabel: '16.5×11.6cm (A5 ngang)',
    widthPx: 624,
    heightPx: 440,
    widthEmu: 5943600,
    heightEmu: 4180000,
  },
  {
    groupCode: 'UNT_30_6_8',
    groupName: 'Phiếu UnT 30.6.8 (Đề Đa Năng - 1 Form/A4)',
    subjectsLabel: 'UnT Labs - Đề kiểm tra mở rộng (30 câu P1 + 6 câu P2 + 8 câu P3)',
    structureDesc: 'Phần I: 30 câu | Phần II: 6 câu | Phần III: 8 câu (Chuẩn UnT A4)',
    standardFileName: 'phieu_unt_30_6_8.png',
    assetPath: '/assets/aistudio/UnT_30.6.8_ABCD_1_Form_cc12e462.pdf',
    publicUrl: '/assets/aistudio/UnT_30.6.8_ABCD_1_Form_cc12e462.pdf',
    fallbackUrl: PHIEU_KHTN_BASE64,
    isPdfSource: true,
    sizeLabel: '16.5×23.3cm (A4)',
    widthPx: 624,
    heightPx: 880,
    widthEmu: 5943600,
    heightEmu: 8390000,
  },
  {
    groupCode: 'UNT_30_8_0',
    groupName: 'Phiếu UnT 30.8.0 (Trắc Nghiệm & Đúng Sai - 2 Forms/A4)',
    subjectsLabel: 'UnT Labs - Không có câu trả lời ngắn (30 câu P1 + 8 câu P2)',
    structureDesc: 'Phần I: 30 câu | Phần II: 8 câu (2 phiếu tiết kiệm giấy/A4)',
    standardFileName: 'phieu_unt_30_8_0.png',
    assetPath: '/assets/aistudio/UnT_30.8.0_ABCD_2_Forms_712d41b2.pdf',
    publicUrl: '/assets/aistudio/UnT_30.8.0_ABCD_2_Forms_712d41b2.pdf',
    fallbackUrl: PHIEU_KHXH_BASE64,
    isPdfSource: true,
    sizeLabel: '16.5×11.6cm (A5 ngang)',
    widthPx: 624,
    heightPx: 440,
    widthEmu: 5943600,
    heightEmu: 4180000,
  },
  {
    groupCode: 'UNT_40_8_6',
    groupName: 'Phiếu UnT 40.8.6 (THPT 2025 - 4 Số Báo Danh)',
    subjectsLabel: 'UnT Labs - Cấu trúc THPT 2025 chuẩn Bộ (40 câu P1 + 8 câu P2 + 6 câu P3)',
    structureDesc: 'Phần I: 40 câu | Phần II: 8 câu | Phần III: 6 câu (Mã đề 4 số)',
    standardFileName: 'phieu_unt_40_8_6.png',
    assetPath: '/assets/aistudio/UnT_40.8.6_ABCD_4_DIGITS_1_Form_5461f856.pdf',
    publicUrl: '/assets/aistudio/UnT_40.8.6_ABCD_4_DIGITS_1_Form_5461f856.pdf',
    fallbackUrl: PHIEU_KHTN_BASE64,
    isPdfSource: true,
    sizeLabel: '16.5×23.3cm (A4)',
    widthPx: 624,
    heightPx: 880,
    widthEmu: 5943600,
    heightEmu: 8390000,
  },
];

// Bộ nhớ đệm DataURL của các mẫu phiếu PDF/JPG để chỉ cần giải mã 1 lần duy nhất
const phieuDataUrlCache = new Map<string, string>();

/**
 * Phân giải đường dẫn file mẫu phiếu về URL đúng vị trí thật của app.
 * - data:/blob:/http(s): giữ nguyên (phiếu mặc định nhúng base64, phiếu
 *   giáo viên tải lên, URL ngoài).
 * - Đường dẫn '/assets/...' (tuyệt đối từ gốc domain) hoặc 'assets/...'
 *   được phân giải tương đối theo thư mục chứa app — vì app build với
 *   vite base './' và chạy dưới thư mục con /tronde/ trên GitHub Pages,
 *   KHÔNG ở gốc domain: '/assets/...' sẽ trỏ nhầm về
 *   https://khaibcmt.github.io/assets/... (404) thay vì
 *   https://khaibcmt.github.io/tronde/assets/...
 */
export function resolvePhieuAssetUrl(url: string): string {
  if (!url) return url;
  if (/^(data|blob|https?):/i.test(url)) return url;
  const clean = url.replace(/^\/+/, '');
  if (typeof window !== 'undefined' && window.location?.href) {
    const base = window.location.href.split('#')[0].split('?')[0];
    const dir = base.endsWith('/')
      ? base
      : base.slice(0, base.lastIndexOf('/') + 1);
    try {
      return new URL(clean, dir).toString();
    } catch {
      return clean;
    }
  }
  return clean;
}

/**
 * Chuyển đổi file/URL phiếu trả lời (.pdf hoặc .jpg/.png) sang Base64 PNG/JPEG DataURL sắc nét.
 * LỖI LÀ NÉM LỖI RÕ RÀNG, KHÔNG tự thế phiếu mặc định vào: phiếu sai cấu
 * trúc thì chấm sai cả bài — giáo viên phải biết mẫu nào lỗi để sửa,
 * tuyệt đối không xuất nhầm phiếu khác.
 */
export async function renderAnswerSheetAssetToDataUrl(
  sourceUrlOrDataUrl: string,
  isPdf?: boolean
): Promise<string> {
  if (!sourceUrlOrDataUrl) {
    throw new Error(
      'Không tải được mẫu phiếu trả lời: chưa chọn mẫu phiếu nào.'
    );
  }
  if (sourceUrlOrDataUrl.startsWith('data:image/')) {
    return sourceUrlOrDataUrl;
  }
  const resolvedUrl = resolvePhieuAssetUrl(sourceUrlOrDataUrl);
  if (phieuDataUrlCache.has(resolvedUrl)) {
    return phieuDataUrlCache.get(resolvedUrl)!;
  }

  try {
    const resp = await fetch(resolvedUrl);
    if (!resp.ok) {
      throw new Error(
        `Không tải được mẫu phiếu trả lời (${sourceUrlOrDataUrl}): máy chủ trả HTTP ${resp.status}. Kiểm tra lại file mẫu trên kho rồi chọn lại.`
      );
    }
    const arrayBuffer = await resp.arrayBuffer();

    if (isPdf || /\.pdf($|\?)/i.test(resolvedUrl)) {
      const loadingTask = pdfjsLib.getDocument({
        data: new Uint8Array(arrayBuffer),
        useSystemFonts: true,
      });
      const pdfDoc = await loadingTask.promise;
      const page = await pdfDoc.getPage(1);
      const viewport = page.getViewport({ scale: 2.2 });
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error(
          `Không vẽ được mẫu phiếu trả lời (${sourceUrlOrDataUrl}): trình duyệt không hỗ trợ canvas 2D.`
        );
      }
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({
        canvasContext: ctx,
        viewport,
        canvas,
      }).promise;
      const pngDataUrl = canvas.toDataURL('image/png', 1.0);
      phieuDataUrlCache.set(resolvedUrl, pngDataUrl);
      return pngDataUrl;
    } else {
      const uint8 = new Uint8Array(arrayBuffer);
      let binary = '';
      const chunkSize = 8192;
      for (let i = 0; i < uint8.length; i += chunkSize) {
        binary += String.fromCharCode(...uint8.subarray(i, i + chunkSize));
      }
      const mime = /\.png($|\?)/i.test(resolvedUrl)
        ? 'image/png'
        : 'image/jpeg';
      const dataUrl = `data:${mime};base64,${btoa(binary)}`;
      phieuDataUrlCache.set(resolvedUrl, dataUrl);
      return dataUrl;
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Không tải được mẫu phiếu')) {
      throw err;
    }
    if (err instanceof Error && err.message.startsWith('Không vẽ được mẫu phiếu')) {
      throw err;
    }
    console.warn('Không thể nạp phiếu trả lời từ đường dẫn:', sourceUrlOrDataUrl, err);
    throw new Error(
      `Không tải được mẫu phiếu trả lời (${sourceUrlOrDataUrl}): ${err instanceof Error ? err.message : 'lỗi không rõ'}. Kiểm tra lại file mẫu trên kho rồi chọn lại.`
    );
  }
}

/**
 * 1. Hàm ánh xạ lấy đúng đường dẫn ảnh phiếu QM 2025 theo môn học (Chuẩn tài liệu kỹ thuật)
 */
export function getPhieuQMBySubject(subjectName: string): string {
  const sub = (subjectName || '').toLowerCase();
  if (sub.includes('toán') || sub.includes('toan')) {
    return 'assets/phieu_toan.jpg';
  }
  if (
    sub.includes('sinh') ||
    sub.includes('lí') ||
    sub.includes('lý') ||
    sub.includes('ly') ||
    sub.includes('hóa') ||
    sub.includes('hoa') ||
    sub.includes('địa') ||
    sub.includes('dia')
  ) {
    return 'assets/phieu_khtn.jpg';
  }
  if (
    sub.includes('anh') ||
    sub.includes('ngoại ngữ') ||
    sub.includes('ngoai ngu')
  ) {
    return 'assets/phieu_ngoaingu.jpg';
  }
  // Các môn còn lại: Sử, Tin, Công nghệ, GDPL
  return 'assets/phieu_khxh.jpg';
}

/**
 * Lấy thông tin chi tiết của mẫu phiếu QM 2025 theo tên môn học
 */
export function getPhieuQMInfoBySubject(subjectName: string): PhieuQM2025Info {
  const matchedPath = getPhieuQMBySubject(subjectName);
  return (
    ALL_PHIEU_QM_2025_TEMPLATES.find((t) => t.assetPath === matchedPath) ||
    ALL_PHIEU_QM_2025_TEMPLATES[1]
  );
}

/**
 * Lấy thông tin mẫu phiếu trả lời đang được chọn trong ShuffleConfig:
 * - Nếu selectedPhieuQMCode === 'AUTO' (hoặc chưa chọn): Tự động lấy theo môn học hiện tại
 * - Nếu selectedPhieuQMCode === 'CUSTOM' và có customPhieuQMDataUrl: Dùng phiếu do giáo viên tự tải lên
 * - Nếu chọn một mã phiếu cụ thể trong kho 9 mẫu phiếu: Lấy đúng mẫu phiếu đó
 */
export function resolvePhieuQMInfoForConfig(config: ShuffleConfig): PhieuQM2025Info {
  const code = config.selectedPhieuQMCode || 'AUTO';
  if (code === 'AUTO') {
    return getPhieuQMInfoBySubject(config.subjectName);
  }
  if (code === 'CUSTOM' && config.customPhieuQMDataUrl) {
    const ratio =
      config.customPhieuQMAspectRatio && config.customPhieuQMAspectRatio > 0.2
        ? config.customPhieuQMAspectRatio
        : 624 / 310;
    const widthEmu = 5943600; // 16.5cm chuẩn lề A4
    const heightEmu = Math.min(8450000, Math.max(1800000, Math.round(widthEmu / ratio)));
    const heightCm = (heightEmu / 360000).toFixed(1);
    return {
      groupCode: 'CUSTOM',
      groupName: 'Phiếu Tùy Chỉnh Của Giáo Viên',
      subjectsLabel: 'Áp dụng cho mọi đề trộn theo tùy chọn của Giáo viên',
      structureDesc: `Tệp tải lên: ${config.customPhieuQMName || 'phieu_tu_chon.png'}`,
      standardFileName: 'phieu_tu_chon_gv.png',
      assetPath: 'custom/phieu_tu_chon_gv.png',
      publicUrl: config.customPhieuQMDataUrl,
      fallbackUrl: config.customPhieuQMDataUrl,
      sizeLabel: `16.5×${heightCm}cm`,
      widthPx: 624,
      heightPx: Math.round(624 / ratio),
      widthEmu,
      heightEmu,
    };
  }
  const found = ALL_PHIEU_QM_2025_TEMPLATES.find((t) => t.groupCode === code);
  return found || getPhieuQMInfoBySubject(config.subjectName);
}

/**
 * Nạp Base64 DataURL của ảnh phiếu QM 2025 theo môn học hoặc theo phiếu giáo viên đã chọn.
 * Lỗi tải/render mẫu đã chọn thì NÉM LỖI (không thế phiếu mặc định) để
 * khâu xuất đề báo rõ cho giáo viên, không xuất nhầm phiếu sai cấu trúc.
 */
export async function loadPhieuQMDataUrlBySubject(
  subjectName: string,
  config?: ShuffleConfig
): Promise<{ info: PhieuQM2025Info; dataUrl: string }> {
  const info = config
    ? resolvePhieuQMInfoForConfig(config)
    : getPhieuQMInfoBySubject(subjectName);
  const resolvedDataUrl = await renderAnswerSheetAssetToDataUrl(
    info.publicUrl,
    info.isPdfSource
  );
  return { info, dataUrl: resolvedDataUrl };
}

/**
 * 2. Tạo khối Paragraph chứa ImageRun (DrawingML) của Phiếu QM 2025 chèn ngay dưới Header Trang 1:
 * - Căn giữa (AlignmentType.CENTER / <w:jc w:val="center"/>)
 * - Khóa cứng tỷ lệ hình ảnh: Width = 16.5cm (624px = 5,943,600 EMUs), Height = 8.2cm (310px = 2,952,750 EMUs)
 * - Khoảng cách dưới: spacing: { after: 200 } (<w:spacing w:before="40" w:after="200"/>)
 */
function buildPhieuQM2025DrawingXml(
  relId: string,
  phieuInfo: PhieuQM2025Info
): string {
  const cx = phieuInfo.widthEmu;  // 5,943,600 EMUs = 16.5 cm (624 px)
  const cy = phieuInfo.heightEmu; // 2,952,750 EMUs = 8.2 cm (310 px)
  const docPrId = 9025;
  return `<w:p>
    <w:pPr>
      <w:spacing w:before="40" w:after="200"/>
      <w:jc w:val="center"/>
    </w:pPr>
    <w:r>
      <w:drawing>
        <wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
          <wp:extent cx="${cx}" cy="${cy}"/>
          <wp:effectExtent l="0" t="0" r="0" b="0"/>
          <wp:docPr id="${docPrId}" name="Phieu_QM_2025_${escapeXml(phieuInfo.groupCode)}" descr="${escapeXml(phieuInfo.standardFileName)}"/>
          <wp:cNvGraphicFramePr>
            <a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/>
          </wp:cNvGraphicFramePr>
          <a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
            <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
              <pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
                <pic:nvPicPr>
                  <pic:cNvPr id="${docPrId + 1}" name="${escapeXml(phieuInfo.standardFileName)}"/>
                  <pic:cNvPicPr>
                    <a:picLocks noChangeAspect="1" noChangeArrowheads="1"/>
                  </pic:cNvPicPr>
                </pic:nvPicPr>
                <pic:blipFill>
                  <a:blip r:embed="${relId}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/>
                  <a:stretch><a:fillRect/></a:stretch>
                </pic:blipFill>
                <pic:spPr bwMode="auto">
                  <a:xfrm>
                    <a:off x="0" y="0"/>
                    <a:ext cx="${cx}" cy="${cy}"/>
                  </a:xfrm>
                  <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
                </pic:spPr>
              </pic:pic>
            </a:graphicData>
          </a:graphic>
        </wp:inline>
      </w:drawing>
    </w:r>
  </w:p>`;
}

/**
 * Tạo đoạn văn bản Word chuẩn Typography & Khoa học Tự nhiên:
 * - Bắt buộc Font Times New Roman kích cỡ 12pt (24 half-points)
 * - Tự động nhận diện và chuyển đổi công thức Toán/Lý sang chuẩn Office Math Markup (<m:oMath>)
 * - Tự động nhận diện chỉ số trên/dưới Hóa học (H₂SO₄, Fe³⁺, SO₄²⁻) sang <w:vertAlign w:val="subscript/superscript"/>
 * - Canh trái (left) hoặc theo tùy chọn, tự động co dãn đều đẹp mắt
 * - Giãn dòng chuẩn Line spacing: 1.15 (w:line="276")
 */
function buildStandardParagraphXml(
  boldPrefix: string,
  bodyText: string,
  options?: {
    hangingIndent?: boolean;
    keepNext?: boolean;
    keepLines?: boolean;
    underlinePrefix?: boolean;
    underlineBody?: boolean;
    redBody?: boolean;
    boldBody?: boolean;
    italicBody?: boolean;
    bodyColorHex?: string;
    prefixColorHex?: string;
    highlightOnlyFirstCharOfPrefix?: boolean;
    align?: 'left' | 'both' | 'center' | 'right';
    spaceBeforeTwips?: number;
    spaceAfterTwips?: number;
    fontSizeHalfPt?: number;
    lineTwips?: number;
    formulaLatex?: string;
    rawFormulaOmmlXml?: string;
    // Run ảnh inline đã dựng sẵn kèm vị trí ký tự trong bodyText (khôi phục
    // vị trí giữa câu từ đề gốc). Có điểm chèn hợp lệ thì thân đoạn được cắt
    // quanh các điểm đó thay vì đẩy mọi ảnh xuống khối riêng dưới thân.
    inlineImageRuns?: Array<{ position: number; xml: string }>;
  }
): string {
  const align = options?.align || 'left';
  const spaceBefore = options?.spaceBeforeTwips ?? 0; // 0 pt
  const spaceAfter = options?.spaceAfterTwips ?? 30; // 1.5 pt = 30 twips (liền mạch, không khoảng trắng thừa)
  const fontSize = options?.fontSizeHalfPt ?? 24; // 12pt = 24 half-points
  const lineTwips = options?.lineTwips ?? 252; // giãn dòng: 240 = 1.0, 276 = 1.15 (theo đề gốc)
  const indXml = options?.hangingIndent
    ? `<w:ind w:left="360" w:hanging="360"/>`
    : '';
  const keepNextXml = options?.keepNext ? '<w:keepNext/>' : '';
  const keepLinesXml = options?.keepLines ? '<w:keepLines/>' : '';

  const prefixColor = options?.prefixColorHex
    ? `<w:color w:val="${options.prefixColorHex}"/>`
    : options?.redBody
    ? '<w:color w:val="FF0000"/>'
    : '';

  const resolvedBodyColorHex = options?.bodyColorHex
    ? options.bodyColorHex
    : options?.redBody
    ? 'FF0000'
    : undefined;

  let prefixRunXml = '';
  if (boldPrefix) {
    if (options?.highlightOnlyFirstCharOfPrefix && boldPrefix.length > 0) {
      const firstChar = boldPrefix.charAt(0);
      const restPrefix = boldPrefix.slice(1);
      prefixRunXml = `<w:r>
        <w:rPr>
          <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
          <w:b/>
          <w:u w:val="single"/>
          <w:color w:val="FF0000"/>
          <w:sz w:val="${fontSize}"/><w:szCs w:val="${fontSize}"/>
        </w:rPr>
        <w:t xml:space="preserve">${escapeXml(firstChar)}</w:t>
      </w:r>${
        restPrefix
          ? `\n      <w:r>
        <w:rPr>
          <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
          <w:b/>
          <w:u w:val="none"/>
          <w:sz w:val="${fontSize}"/><w:szCs w:val="${fontSize}"/>
        </w:rPr>
        <w:t xml:space="preserve">${escapeXml(restPrefix)}</w:t>
      </w:r>`
          : ''
      }`;
    } else {
      prefixRunXml = `<w:r>
        <w:rPr>
          <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
          <w:b/>
          ${options?.underlinePrefix || options?.underlineBody ? '<w:u w:val="single"/>' : ''}
          ${prefixColor}
          <w:sz w:val="${fontSize}"/><w:szCs w:val="${fontSize}"/>
        </w:rPr>
        <w:t xml:space="preserve">${escapeXml(boldPrefix)}</w:t>
      </w:r>`;
    }
  }

  // Chuyển đổi nội dung thân đoạn văn qua bộ xử lý Toán - Lý - Hóa (OMML + Subscript/Superscript)
  // Hỗ trợ xuống dòng mềm (\n) bên trong thân câu hỏi (ví dụ câu hỏi có nhiều dòng dữ kiện hoặc bảng ghép đôi Cột A - Cột B)
  let bodyRunXml = '';
  if (bodyText) {
    const renderTextSegment = (segment: string): string =>
      segment
        .split(/\r?\n/)
        .map((line, idx) => {
          const lineXml = buildRichScientificRunsAndMathXml(
            line,
            {
              bold: options?.boldBody,
              italic: options?.italicBody,
              underline: options?.underlineBody,
              colorHex: resolvedBodyColorHex,
              fontSizeHalfPt: fontSize,
            },
            options?.rawFormulaOmmlXml && options?.formulaLatex
              ? { latex: options.formulaLatex, ommlXml: options.rawFormulaOmmlXml }
              : undefined
          );
          if (idx === 0) return lineXml;
          return `<w:r><w:br/></w:r>\n${lineXml}`;
        })
        .join('\n');
    // Khi câu có công thức OMML cấp câu (formulaLatex) thì giữ đường cũ; các
    // câu còn lại: xen ảnh nhỏ vào ĐÚNG vị trí giữa câu đã khôi phục.
    const interleaved =
      options?.inlineImageRuns && options.inlineImageRuns.length > 0 && !options?.formulaLatex
        ? interleaveInlineImageRuns(bodyText, options.inlineImageRuns, renderTextSegment)
        : null;
    bodyRunXml = interleaved !== null ? interleaved : renderTextSegment(bodyText);
  }

  return `<w:p>
    <w:pPr>
      <w:widowControl w:val="0"/>
      ${keepLinesXml}
      ${keepNextXml}
      <w:spacing w:before="${spaceBefore}" w:after="${spaceAfter}" w:line="${lineTwips}" w:lineRule="auto"/>
      ${indXml}
      <w:jc w:val="${align}"/>
    </w:pPr>
    ${prefixRunXml}
    ${bodyRunXml}
  </w:p>`;
}

/**
 * Tạo Khung Tiêu Đề Đề Thi Chuẩn Quốc Ngữ (2 cột: Sở/Trường bên trái - Quốc hiệu/Tiêu ngữ hoặc Kỳ thi/Mã đề bên phải)
 * Tất cả dùng Times New Roman 12pt
 */
function buildExamNationalHeaderTableXml(
  config: ShuffleConfig,
  examCodeLabel?: string,
  hasEmbeddedPhieuQM2025: boolean = false
): string {
  const leftCellParagraphs = [
    buildStandardParagraphXml((config.departmentName || 'SỞ GIÁO DỤC VÀ ĐÀO TẠO').toUpperCase(), '', {
      align: 'center',
      spaceAfterTwips: 40,
      fontSizeHalfPt: 24,
    }),
    buildStandardParagraphXml((config.schoolName || 'TRƯỜNG THPT').toUpperCase(), '', {
      align: 'center',
      underlinePrefix: true,
      spaceAfterTwips: 60,
      fontSizeHalfPt: 24,
    }),
    buildStandardParagraphXml(config.examSubtitle || '( Đề chính thức )', '', {
      align: 'center',
      spaceAfterTwips: 40,
      fontSizeHalfPt: 24,
    }),
  ].join('\n');

  const rightCellParagraphs = [
    buildStandardParagraphXml(
      (config.nationalHeader || 'CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM').toUpperCase(),
      '',
      {
        align: 'center',
        spaceAfterTwips: 40,
        fontSizeHalfPt: 24,
      }
    ),
    buildStandardParagraphXml(
      config.nationalMotto || 'Độc lập - Tự do - Hạnh phúc',
      '',
      {
        align: 'center',
        underlinePrefix: true,
        spaceAfterTwips: 60,
        fontSizeHalfPt: 24,
      }
    ),
    buildStandardParagraphXml(
      `${(config.examTitle || 'ĐỀ KIỂM TRA ĐỊNH KỲ').toUpperCase()} (${config.schoolYear || '2024 - 2025'})`,
      '',
      {
        align: 'center',
        spaceAfterTwips: 40,
        fontSizeHalfPt: 24,
      }
    ),
    buildStandardParagraphXml(
      `Môn thi: ${(config.subjectName || 'TOÁN HỌC').toUpperCase()}`,
      ` — Thời gian làm bài: ${config.durationMinutes || 90} phút`,
      {
        align: 'center',
        italicBody: true,
        spaceAfterTwips: 40,
        fontSizeHalfPt: 24,
      }
    ),
  ].join('\n');

  const codeBoxXml = examCodeLabel
    ? `<w:p>
        <w:pPr>
          <w:spacing w:before="60" w:after="${hasEmbeddedPhieuQM2025 ? '60' : '120'}"/>
          <w:jc w:val="center"/>
        </w:pPr>
        <w:r>
          <w:rPr>
            <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
            <w:b/>
            <w:color w:val="1E3A8A"/>
            <w:sz w:val="24"/><w:szCs w:val="24"/>
          </w:rPr>
          <w:t xml:space="preserve">${escapeXml(examCodeLabel)}</w:t>
        </w:r>
      </w:p>`
    : '';

  return `<w:tbl>
    <w:tblPr>
      <w:tblW w:w="5000" w:type="pct"/>
      <w:tblBorders>
        <w:top w:val="single" w:sz="6" w:space="0" w:color="94A3B8"/>
        <w:left w:val="single" w:sz="6" w:space="0" w:color="94A3B8"/>
        <w:bottom w:val="single" w:sz="6" w:space="0" w:color="94A3B8"/>
        <w:right w:val="single" w:sz="6" w:space="0" w:color="94A3B8"/>
        <w:insideH w:val="none" w:sz="0" w:space="0" w:color="auto"/>
        <w:insideV w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
      </w:tblBorders>
      <w:tblCellMar>
        <w:top w:w="80" w:type="dxa"/>
        <w:left w:w="100" w:type="dxa"/>
        <w:bottom w:w="80" w:type="dxa"/>
        <w:right w:w="100" w:type="dxa"/>
      </w:tblCellMar>
    </w:tblPr>
    <w:tr>
      <w:tc>
        <w:tcPr><w:tcW w:w="2100" w:type="pct"/></w:tcPr>
        ${leftCellParagraphs}
      </w:tc>
      <w:tc>
        <w:tcPr><w:tcW w:w="2900" w:type="pct"/></w:tcPr>
        ${rightCellParagraphs}
      </w:tc>
    </w:tr>
  </w:tbl>
  ${codeBoxXml}`;
}

/**
 * Ước lượng bề rộng HIỂN THỊ (twips) của phần chữ một phương án ở cỡ 12pt:
 * bóc vỏ LaTeX ($...$, tên lệnh \frac, \infty...) để đo theo nội dung SẼ IN
 * RA GIẤY, không đo theo mã nguồn LaTeX. (Bộ tính layout ở khâu đọc file đo
 * theo độ dài mã nguồn nên một phương án in ra chỉ ~7 ký tự như "(-∞; 1)"
 * cũng bị tính thành 16 ký tự và bị ép sang bố cục thưa oan.)
 */
function estimateRenderedTextWidthTwips(text: string): number {
  if (!text) return 0;
  let t = text.replace(/\$/g, '');
  // \frac{a}{b} / \dfrac{a}{b}: bề rộng ~ vế dài hơn + 1 ký tự (gạch phân số)
  t = t.replace(
    /\\[a-zA-Z]*frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g,
    (_m, a, b) => 'x'.repeat(Math.max(a.length, b.length) + 1)
  );
  // \sqrt{a} ~ a + 1 ký tự
  t = t.replace(/\\sqrt\s*\{([^{}]*)\}/g, (_m, a) => 'x'.repeat(a.length + 1));
  // Các lệnh còn lại (\infty, \alpha, \pi...) ~ 1 ký tự; bỏ { } và ký tự thoát
  t = t.replace(/\\[a-zA-Z]+/g, '∞');
  t = t.replace(/[{}\\]/g, '');
  t = t.replace(/\s+/g, ' ').trim();
  // Times New Roman 12pt: ký tự trung bình ~112 twips (chữ số ~120, chữ thường ~100)
  return t.length * 112;
}

/**
 * Quyết định bố cục phương án Phần I NGAY TẠI KHÂU XUẤT, theo bề rộng hiển
 * thị thật (chữ đã bóc vỏ LaTeX + bề rộng ảnh công thức/hình của phương án):
 * - Ngắn (mỗi phương án <= ~2480 twips): 1 hàng 4 cột như đề gốc.
 * - Trung bình (<= ~5100 twips): 2 cột x 2 hàng.
 * - Dài, có xuống dòng, có ma trận \begin, hoặc có hình lớn (cao > 1500
 *   twips / rộng > 4700 twips): xếp dọc, mỗi phương án một đoạn.
 * Chỉ áp dụng khi giáo viên để bố cục AUTO; chọn tay thì tôn trọng lựa chọn.
 */
export function computeExportOptionLayout(
  options: OptionPart1[],
  imageRelMap?: Map<string, string>
): '1_ROW_4_COL' | '2_ROW_2_COL' | '4_ROW_1_COL' {
  if (!options || options.length !== 4) return '4_ROW_1_COL';
  const LABEL_W_TWIPS = 430; // "A. " ở 12pt bold + khoảng đệm
  let maxW = 0;
  for (const opt of options) {
    const rawText = opt.text || '';
    if (/[\r\n]/.test(rawText) || /\\begin\s*\{/.test(rawText)) {
      return '4_ROW_1_COL';
    }
    let w = LABEL_W_TWIPS + estimateRenderedTextWidthTwips(rawText);
    for (const img of opt.images || []) {
      // Ảnh đã bị loại ở khâu gom ảnh (không giải mã được) thì không tính
      if (
        imageRelMap &&
        !imageRelMap.has(img.id) &&
        !imageRelMap.has(img.dataUrl)
      ) {
        continue;
      }
      const ext = computeImageExtentTwips(img);
      if (ext.hTwips > 1500 || ext.wTwips > 4700) {
        return '4_ROW_1_COL';
      }
      w += ext.wTwips;
    }
    if (w > maxW) maxW = w;
  }
  // Công thức cao (phân số/căn/tích phân) trong chữ: không ép 4 cột 1 hàng
  const hasTallMathText = options.some((o) =>
    /\\(?:frac|dfrac|tfrac|sqrt|int|sum)/i.test(o.text || '')
  );
  if (maxW <= 2480 && !hasTallMathText) return '1_ROW_4_COL';
  if (maxW <= 5100) return '2_ROW_2_COL';
  return '4_ROW_1_COL';
}

/**
 * Tự động dàn dòng phương án Phần I bằng ĐOẠN VĂN THUẦN (<w:p>) + TAB STOPS (<w:tabs>):
 * - TUYỆT ĐỐI KHÔNG dùng bảng (<w:tbl>) để giáo viên dễ dàng chỉnh sửa trực tiếp từng đáp án như văn bản thường trong Word.
 * - Không khóa keepNext/keepLines để các câu hỏi chảy liền mạch sát tới cuối trang, triệt tiêu 100% khoảng trắng thừa cuối trang.
 * - Khi highlightCorrect = true (Đề gốc / Đề AI gốc): CHỈ tô đỏ và gạch chân duy nhất ký tự chữ cái đáp án đúng (A, B, C, D), tuyệt đối không gạch chân dấu chấm hay nội dung câu trả lời.
 */
function buildPart1OptionsWithTabStopsXml(
  options: OptionPart1[],
  layout: '1_ROW_4_COL' | '2_ROW_2_COL' | '4_ROW_1_COL',
  highlightCorrect: boolean,
  imageRelMap?: Map<string, string>
): string {
  if (!options || options.length === 0) return '';

  // Phương án CÓ ẢNH (công thức MathType dạng ảnh, đồ thị, hình vẽ làm phương
  // án — rất phổ biến ở môn Toán): ảnh được nhúng INLINE ngay trong cùng đoạn
  // của phương án, liền sau nhãn và phần chữ (xem buildOptionRunsXml), nên vẫn
  // dùng được bố cục tab-stop 4 cột / 2x2 như đề gốc. TUYỆT ĐỐI không tách
  // ảnh thành đoạn riêng canh giữa như bản cũ — đó là nguyên nhân phương án bị
  // xếp dọc, công thức lạc tuốt sang phải và đề phình từ 5 trang lên 7 trang.

  const buildOptionRunsXml = (opt: OptionPart1): string => {
    const isMarked = highlightCorrect && opt.isCorrect;
    const prefixRun = isMarked
      ? `<w:r>
      <w:rPr>
        <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
        <w:b/>
        <w:u w:val="single"/>
        <w:color w:val="FF0000"/>
        <w:sz w:val="24"/><w:szCs w:val="24"/>
      </w:rPr>
      <w:t xml:space="preserve">${escapeXml(opt.currentLabel)}</w:t>
    </w:r>
    <w:r>
      <w:rPr>
        <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
        <w:b/>
        <w:u w:val="none"/>
        <w:sz w:val="24"/><w:szCs w:val="24"/>
      </w:rPr>
      <w:t xml:space="preserve">. </w:t>
    </w:r>`
      : `<w:r>
      <w:rPr>
        <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
        <w:b/>
        <w:color w:val="0000FF"/>
        <w:sz w:val="24"/><w:szCs w:val="24"/>
      </w:rPr>
      <w:t xml:space="preserve">${escapeXml(opt.currentLabel)}. </w:t>
    </w:r>`;

    const renderOptText = (segment: string): string =>
      buildRichScientificRunsAndMathXml(segment, {
        underline: false,
        colorHex: undefined,
        fontSizeHalfPt: 24,
      });

    // Ảnh của phương án có VỊ TRÍ INLINE khôi phục được từ đề gốc (placement
    // theo id ảnh): xen vào ĐÚNG vị trí giữa nội dung phương án như đề gốc.
    const placedPoints: Array<{ position: number; xml: string }> = [];
    const placedIds = new Set<string>();
    for (const r of resolveInlineImagePositions(opt.text, opt.inlineImages, opt.images)) {
      const rId = imageRelMap?.get(r.img.id) || imageRelMap?.get(r.img.dataUrl);
      if (!rId) continue;
      placedPoints.push({
        position: r.position,
        xml: buildInlineImageRunXml(rId, r.img, 0),
      });
      placedIds.add(r.img.id);
    }
    const interleavedBody =
      placedPoints.length > 0
        ? interleaveInlineImageRuns(opt.text, placedPoints, renderOptText)
        : null;
    const bodyRuns = interleavedBody !== null ? interleavedBody : renderOptText(opt.text);

    // Ảnh của phương án KHÔNG khôi phục được vị trí (không có placement):
    // nhúng INLINE nối tiếp ngay sau phần chữ trong cùng một đoạn như trước.
    // Ảnh không có trong imageRelMap (đã bị loại ở khâu gom ảnh vì không giải
    // mã được) thì bỏ qua, không sinh run rỗng.
    const imageRuns = (opt.images || [])
      .filter((img) => !placedIds.has(img.id))
      .map((img) => {
        const rId =
          imageRelMap?.get(img.id) || imageRelMap?.get(img.dataUrl);
        return rId ? buildInlineImageRunXml(rId, img, 0) : '';
      })
      .filter(Boolean)
      .join('\n');
    const spaceRun =
      imageRuns && (opt.text || '').trim()
        ? `<w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr><w:t xml:space="preserve"> </w:t></w:r>`
        : '';

    return `${prefixRun}\n${bodyRuns}${imageRuns ? `\n${spaceRun}${imageRuns}` : ''}`;
  };

  const tabRunXml = `<w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr><w:tab/></w:r>`;

  if (layout === '1_ROW_4_COL' && options.length === 4) {
    const rowRuns = [
      buildOptionRunsXml(options[0]),
      tabRunXml,
      buildOptionRunsXml(options[1]),
      tabRunXml,
      buildOptionRunsXml(options[2]),
      tabRunXml,
      buildOptionRunsXml(options[3]),
    ].join('\n');

    return `<w:p>
      <w:pPr>
        <w:widowControl w:val="0"/>
        <w:keepLines/>
        <w:tabs>
          <w:tab w:val="left" w:pos="2835"/>
          <w:tab w:val="left" w:pos="5386"/>
          <w:tab w:val="left" w:pos="7937"/>
        </w:tabs>
        <w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/>
        <w:jc w:val="left"/>
      </w:pPr>
      ${rowRuns}
    </w:p>`;
  }

  if (layout === '2_ROW_2_COL' && options.length === 4) {
    const row1Runs = [
      buildOptionRunsXml(options[0]),
      tabRunXml,
      buildOptionRunsXml(options[1]),
    ].join('\n');

    const row2Runs = [
      buildOptionRunsXml(options[2]),
      tabRunXml,
      buildOptionRunsXml(options[3]),
    ].join('\n');

    return `<w:p>
      <w:pPr>
        <w:widowControl w:val="0"/>
        <w:keepLines/>
        <w:keepNext/>
        <w:tabs>
          <w:tab w:val="left" w:pos="5245"/>
        </w:tabs>
        <w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/>
        <w:jc w:val="left"/>
      </w:pPr>
      ${row1Runs}
    </w:p>
    <w:p>
      <w:pPr>
        <w:widowControl w:val="0"/>
        <w:keepLines/>
        <w:tabs>
          <w:tab w:val="left" w:pos="5245"/>
        </w:tabs>
        <w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/>
        <w:jc w:val="left"/>
      </w:pPr>
      ${row2Runs}
    </w:p>`;
  }

  // Mặc định: 4_ROW_1_COL (mỗi phương án 1 đoạn văn riêng biệt; ảnh/công thức
  // vẫn nhúng inline ngay sau nhãn nhờ buildOptionRunsXml; các đoạn giữ dính
  // nhau bằng keepNext để không bị cắt ngang trang giữa chừng)
  return options
    .map((opt, idx) => {
      const isLast = idx === options.length - 1;
      return `<w:p>
      <w:pPr>
        <w:widowControl w:val="0"/>
        <w:keepLines/>
        ${isLast ? '' : '<w:keepNext/>'}
        <w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/>
        <w:jc w:val="left"/>
      </w:pPr>
      ${buildOptionRunsXml(opt)}
    </w:p>`;
    })
    .join('\n');
}

export interface FinalGateWarning {
  questionDisplayIndex: number;
  part: string;
  message: string;
}

let lastFinalGateWarnings: FinalGateWarning[] = [];

/**
 * Cảnh báo của Khâu kiểm duyệt cuối ở lần chạy gần nhất (đọc sau khi xuất bản
 * để biết câu nào nhắc tới hình vẽ nhưng thiếu ảnh, câu nào còn dấu mất công thức).
 */
export function getLastFinalGateWarnings(): FinalGateWarning[] {
  return [...lastFinalGateWarnings];
}

/**
 * Khâu kiểm duyệt cuối (Final Validation Gate):
 * 1. Quét toàn bộ câu hỏi đề thi, triệt tiêu mọi phương án hoặc mệnh đề rỗng (A. . hoặc a) .)
 * 2. Chạy tầng vá khoảng trống ngữ cảnh — CHỈ đánh dấu [MẤT CÔNG THỨC], không tự bịa nội dung
 * 3. Phát hiện câu hỏi có dẫn chiếu hình ảnh ("như hình bên", "như Hình 1", "tham khảo hình vẽ")
 *    nhưng chưa có ảnh gắn kèm -> ghi vào DANH SÁCH CẢNH BÁO (getLastFinalGateWarnings)
 *    TUYỆT ĐỐI KHÔNG tự chèn ảnh minh họa giả vào đề thi: thiếu ảnh là lỗi của dữ liệu,
 *    giáo viên phải gắn ảnh thật. Đề vẫn được xuất (không kèm hình giả) để giáo viên đối chiếu.
 */
export function runFinalValidationGateAndRepair(
  questions: ExamQuestion[]
): ExamQuestion[] {
  const warnings: FinalGateWarning[] = [];
  const repairedQuestions = questions.map((q) => {
    // 1. Vá các khoảng trống bị đục lỗ trong phần dẫn (chỉ đánh dấu, không bịa công thức)
    const healedStem = healHollowedContextGaps(q.stemText || '');

    // 2. Kiểm tra nếu câu dẫn có cụm từ "như hình bên", "như Hình 1", "tham khảo hình vẽ"
    // nhưng không có ảnh nào (kể cả ở phương án / ý con) -> cảnh báo cứng, KHÔNG chèn hình giả
    const images = q.images ? [...q.images] : [];
    const totalImages =
      images.length +
      (q.options || []).reduce((acc, o) => acc + (o.images?.length || 0), 0) +
      (q.subItems || []).reduce((acc, s) => acc + (s.images?.length || 0), 0);
    const hasImageMention =
      /(?:như\s+hình\s+bên|như\s+Hình\s*\d+|tham\s+khảo\s+hình|nhìn\s+hình|quan\s+sát\s+hình|sơ\s+đồ\s+dưới\s+đây|đồ\s+thị\s+hình\s+bên)/i.test(
        healedStem
      );
    if (hasImageMention && totalImages === 0) {
      warnings.push({
        questionDisplayIndex: q.displayIndex,
        part: q.part,
        message: `Câu ${q.displayIndex} (${q.part}): Câu dẫn có nhắc tới hình vẽ nhưng chưa có ảnh gắn kèm. Hệ thống không tự chèn hình minh họa giả — giáo viên vui lòng gắn ảnh thật trước khi phát đề.`,
      });
    }
    if (healedStem.includes('[MẤT CÔNG THỨC]')) {
      warnings.push({
        questionDisplayIndex: q.displayIndex,
        part: q.part,
        message: `Câu ${q.displayIndex} (${q.part}): Còn vị trí [MẤT CÔNG THỨC] trong câu dẫn — giáo viên vui lòng bổ sung lại công thức từ đề gốc.`,
      });
    }

    // 3. Khóa chống đáp án rỗng ở Phần I
    if (q.part === 'PART_1') {
      const repaired = enforceStrictFourOptionsPart1({
        ...q,
        stemText: healedStem,
        images,
        hasImage: images.length > 0,
      });
      return repaired;
    }

    // 4. Khóa chống mệnh đề rỗng ở Phần II
    if (q.part === 'PART_2') {
      const repaired = enforceStrictFourSubItemsPart2({
        ...q,
        stemText: healedStem,
        images,
        hasImage: images.length > 0,
      });
      return repaired;
    }

    return {
      ...q,
      stemText: healedStem,
      images,
      hasImage: images.length > 0,
    };
  });

  lastFinalGateWarnings = warnings;
  for (const w of warnings) {
    console.warn(`[FinalGate] ${w.message}`);
  }
  return repairedQuestions;
}

/**
 * Tạo Khung Đáp Án 3 Cột Mầu (Giống hệt hình mẫu đính kèm):
 * - Cột 1 (Khung Xanh Dương nhạt #F0F6FF, viền #93C5FD): PHẦN I (4 lựa chọn) chia 3 cột con bên trong: 1. B | 2. A | 3. B
 * - Cột 2 (Khung Xanh Lá nhạt #ECFDF5, viền #6EE7B7): PHẦN II (Đúng / Sai) dạng pill: Câu 1: ĐSĐĐ (TFTT)
 * - Cột 3 (Khung Vàng Cam nhạt #FFFBEB, viền #FCD34D): PHẦN III (Trả lời ngắn) dạng pill: Câu 1: 375
 * Tất cả dùng font Times New Roman 12pt!
 */
export function buildVariant3ColumnAnswerCardXml(variant: ShuffledVariant): string {
  // --- CỘT 1: PHẦN I (chia lưới 3 cột con) ---
  const p1Items = variant.answerKey.part1;
  const p1Rows: string[] = [];
  for (let i = 0; i < p1Items.length; i += 3) {
    const rowCells: string[] = [];
    for (let c = 0; c < 3; c++) {
      const item = p1Items[i + c];
      if (item) {
        rowCells.push(`<w:tc>
          <w:tcPr>
            <w:tcW w:w="1666" w:type="pct"/>
            <w:tcBorders>
              <w:top w:val="single" w:sz="6" w:space="0" w:color="BFDBFE"/>
              <w:left w:val="single" w:sz="6" w:space="0" w:color="BFDBFE"/>
              <w:bottom w:val="single" w:sz="6" w:space="0" w:color="BFDBFE"/>
              <w:right w:val="single" w:sz="6" w:space="0" w:color="BFDBFE"/>
            </w:tcBorders>
            <w:shd w:val="clear" w:color="auto" w:fill="FFFFFF"/>
          </w:tcPr>
          <w:p>
            <w:pPr>
              <w:spacing w:before="40" w:after="40"/>
              <w:jc w:val="center"/>
            </w:pPr>
            <w:r>
              <w:rPr>
                <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
                <w:b/>
                <w:color w:val="1E293B"/>
                <w:sz w:val="24"/><w:szCs w:val="24"/>
              </w:rPr>
              <w:t xml:space="preserve">${item.questionNumber}. </w:t>
            </w:r>
            <w:r>
              <w:rPr>
                <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
                <w:b/>
                <w:color w:val="E11D48"/>
                <w:sz w:val="24"/><w:szCs w:val="24"/>
              </w:rPr>
              <w:t xml:space="preserve">${escapeXml(item.answer)}</w:t>
            </w:r>
          </w:p>
        </w:tc>`);
      } else {
        rowCells.push(`<w:tc>
          <w:tcPr>
            <w:tcW w:w="1666" w:type="pct"/>
            <w:tcBorders>
              <w:top w:val="none" w:sz="0" w:space="0" w:color="auto"/>
              <w:left w:val="none" w:sz="0" w:space="0" w:color="auto"/>
              <w:bottom w:val="none" w:sz="0" w:space="0" w:color="auto"/>
              <w:right w:val="none" w:sz="0" w:space="0" w:color="auto"/>
            </w:tcBorders>
          </w:tcPr>
          <w:p/>
        </w:tc>`);
      }
    }
    p1Rows.push(`<w:tr>${rowCells.join('')}</w:tr>`);
  }

  const p1InnerTableXml =
    p1Rows.length > 0
      ? `<w:tbl>
          <w:tblPr>
            <w:tblW w:w="5000" w:type="pct"/>
            <w:tblCellSpacing w:w="45" w:type="dxa"/>
            <w:tblCellMar>
              <w:top w:w="40" w:type="dxa"/>
              <w:left w:w="60" w:type="dxa"/>
              <w:bottom w:w="40" w:type="dxa"/>
              <w:right w:w="60" w:type="dxa"/>
            </w:tblCellMar>
          </w:tblPr>
          ${p1Rows.join('\n')}
        </w:tbl>`
      : buildStandardParagraphXml('Không có câu hỏi Phần I', '', { fontSizeHalfPt: 24 });

  // --- CỘT 2: PHẦN II (Đúng / Sai) ---
  const p2Rows = variant.answerKey.part2.map(
    (item) => `<w:tr>
      <w:tc>
        <w:tcPr>
          <w:tcW w:w="5000" w:type="pct"/>
          <w:tcBorders>
            <w:top w:val="single" w:sz="6" w:space="0" w:color="6EE7B7"/>
            <w:left w:val="single" w:sz="6" w:space="0" w:color="6EE7B7"/>
            <w:bottom w:val="single" w:sz="6" w:space="0" w:color="6EE7B7"/>
            <w:right w:val="single" w:sz="6" w:space="0" w:color="6EE7B7"/>
          </w:tcBorders>
          <w:shd w:val="clear" w:color="auto" w:fill="FFFFFF"/>
        </w:tcPr>
        <w:p>
          <w:pPr>
            <w:spacing w:before="40" w:after="40"/>
            <w:jc w:val="both"/>
          </w:pPr>
          <w:r>
            <w:rPr>
              <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
              <w:b/>
              <w:color w:val="1E293B"/>
              <w:sz w:val="24"/><w:szCs w:val="24"/>
            </w:rPr>
            <w:t xml:space="preserve">Câu ${item.questionNumber}:    </w:t>
          </w:r>
          <w:r>
            <w:rPr>
              <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
              <w:b/>
              <w:color w:val="047857"/>
              <w:sz w:val="24"/><w:szCs w:val="24"/>
            </w:rPr>
            <w:t xml:space="preserve">${escapeXml(item.dsString)} (${escapeXml(item.tfString)})</w:t>
          </w:r>
        </w:p>
      </w:tc>
    </w:tr>`
  );

  const p2InnerTableXml =
    p2Rows.length > 0
      ? `<w:tbl>
          <w:tblPr>
            <w:tblW w:w="5000" w:type="pct"/>
            <w:tblCellSpacing w:w="45" w:type="dxa"/>
            <w:tblCellMar>
              <w:top w:w="40" w:type="dxa"/>
              <w:left w:w="100" w:type="dxa"/>
              <w:bottom w:w="40" w:type="dxa"/>
              <w:right w:w="100" w:type="dxa"/>
            </w:tblCellMar>
          </w:tblPr>
          ${p2Rows.join('\n')}
        </w:tbl>`
      : buildStandardParagraphXml('Không có câu hỏi Phần II', '', { fontSizeHalfPt: 24 });

  // --- CỘT 3: PHẦN III (Trả lời ngắn) ---
  const p3Rows = variant.answerKey.part3.map(
    (item) => `<w:tr>
      <w:tc>
        <w:tcPr>
          <w:tcW w:w="5000" w:type="pct"/>
          <w:tcBorders>
            <w:top w:val="single" w:sz="6" w:space="0" w:color="FCD34D"/>
            <w:left w:val="single" w:sz="6" w:space="0" w:color="FCD34D"/>
            <w:bottom w:val="single" w:sz="6" w:space="0" w:color="FCD34D"/>
            <w:right w:val="single" w:sz="6" w:space="0" w:color="FCD34D"/>
          </w:tcBorders>
          <w:shd w:val="clear" w:color="auto" w:fill="FFFFFF"/>
        </w:tcPr>
        <w:p>
          <w:pPr>
            <w:spacing w:before="40" w:after="40"/>
            <w:jc w:val="both"/>
          </w:pPr>
          <w:r>
            <w:rPr>
              <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
              <w:b/>
              <w:color w:val="1E293B"/>
              <w:sz w:val="24"/><w:szCs w:val="24"/>
            </w:rPr>
            <w:t xml:space="preserve">Câu ${item.questionNumber}:          </w:t>
          </w:r>
          <w:r>
            <w:rPr>
              <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
              <w:b/>
              <w:color w:val="E11D48"/>
              <w:sz w:val="24"/><w:szCs w:val="24"/>
            </w:rPr>
            <w:t xml:space="preserve">${escapeXml(item.answer)}</w:t>
          </w:r>
        </w:p>
      </w:tc>
    </w:tr>`
  );

  const p3InnerTableXml =
    p3Rows.length > 0
      ? `<w:tbl>
          <w:tblPr>
            <w:tblW w:w="5000" w:type="pct"/>
            <w:tblCellSpacing w:w="45" w:type="dxa"/>
            <w:tblCellMar>
              <w:top w:w="40" w:type="dxa"/>
              <w:left w:w="100" w:type="dxa"/>
              <w:bottom w:w="40" w:type="dxa"/>
              <w:right w:w="100" w:type="dxa"/>
            </w:tblCellMar>
          </w:tblPr>
          ${p3Rows.join('\n')}
        </w:tbl>`
      : buildStandardParagraphXml('Không có câu hỏi Phần III', '', { fontSizeHalfPt: 24 });

  // --- BẢNG KHUNG BAO CHUNG CHO MÃ ĐỀ (GỒM TIÊU ĐỀ MÃ ĐỀ + 3 KHUNG MÀU PHẦN I, II, III) ---
  return `<w:tbl>
    <w:tblPr>
      <w:tblW w:w="5000" w:type="pct"/>
      <w:tblCellSpacing w:w="80" w:type="dxa"/>
      <w:tblBorders>
        <w:top w:val="single" w:sz="10" w:space="0" w:color="38BDF8"/>
        <w:left w:val="single" w:sz="10" w:space="0" w:color="38BDF8"/>
        <w:bottom w:val="single" w:sz="10" w:space="0" w:color="38BDF8"/>
        <w:right w:val="single" w:sz="10" w:space="0" w:color="38BDF8"/>
      </w:tblBorders>
      <w:shd w:val="clear" w:color="auto" w:fill="FFFFFF"/>
      <w:tblCellMar>
        <w:top w:w="100" w:type="dxa"/>
        <w:left w:w="100" w:type="dxa"/>
        <w:bottom w:w="100" w:type="dxa"/>
        <w:right w:w="100" w:type="dxa"/>
      </w:tblCellMar>
    </w:tblPr>
    <w:tr>
      <w:tc>
        <w:tcPr>
          <w:tcW w:w="5000" w:type="pct"/>
          <w:gridSpan w:val="3"/>
          <w:tcBorders>
            <w:top w:val="single" w:sz="6" w:space="0" w:color="0284C7"/>
            <w:left w:val="single" w:sz="6" w:space="0" w:color="0284C7"/>
            <w:bottom w:val="single" w:sz="6" w:space="0" w:color="0284C7"/>
            <w:right w:val="single" w:sz="6" w:space="0" w:color="0284C7"/>
          </w:tcBorders>
          <w:shd w:val="clear" w:color="auto" w:fill="E0F2FE"/>
        </w:tcPr>
        <w:p>
          <w:pPr>
            <w:spacing w:before="40" w:after="40"/>
            <w:jc w:val="left"/>
          </w:pPr>
          <w:r>
            <w:rPr>
              <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
              <w:b/>
              <w:color w:val="0F172A"/>
              <w:sz w:val="24"/><w:szCs w:val="24"/>
            </w:rPr>
            <w:t xml:space="preserve">BẢNG ĐÁP ÁN MÃ ĐỀ: ${escapeXml(variant.examCode)}</w:t>
          </w:r>
        </w:p>
      </w:tc>
    </w:tr>
    <w:tr>
      <!-- Cột 1: PHẦN I -->
      <w:tc>
        <w:tcPr>
          <w:tcW w:w="1750" w:type="pct"/>
          <w:tcBorders>
            <w:top w:val="single" w:sz="8" w:space="0" w:color="93C5FD"/>
            <w:left w:val="single" w:sz="8" w:space="0" w:color="93C5FD"/>
            <w:bottom w:val="single" w:sz="8" w:space="0" w:color="93C5FD"/>
            <w:right w:val="single" w:sz="8" w:space="0" w:color="93C5FD"/>
          </w:tcBorders>
          <w:shd w:val="clear" w:color="auto" w:fill="F0F6FF"/>
        </w:tcPr>
        ${buildStandardParagraphXml('PHẦN I (4 lựa chọn)', '', {
          prefixColorHex: '1E3A8A',
          underlinePrefix: true,
          spaceAfterTwips: 80,
          fontSizeHalfPt: 24,
        })}
        ${p1InnerTableXml}
        <w:p><w:pPr><w:spacing w:before="0" w:after="20"/></w:pPr></w:p>
      </w:tc>

      <!-- Cột 2: PHẦN II -->
      <w:tc>
        <w:tcPr>
          <w:tcW w:w="1650" w:type="pct"/>
          <w:tcBorders>
            <w:top w:val="single" w:sz="8" w:space="0" w:color="6EE7B7"/>
            <w:left w:val="single" w:sz="8" w:space="0" w:color="6EE7B7"/>
            <w:bottom w:val="single" w:sz="8" w:space="0" w:color="6EE7B7"/>
            <w:right w:val="single" w:sz="8" w:space="0" w:color="6EE7B7"/>
          </w:tcBorders>
          <w:shd w:val="clear" w:color="auto" w:fill="ECFDF5"/>
        </w:tcPr>
        ${buildStandardParagraphXml('PHẦN II (Đúng / Sai)', '', {
          prefixColorHex: '065F46',
          underlinePrefix: true,
          spaceAfterTwips: 80,
          fontSizeHalfPt: 24,
        })}
        ${p2InnerTableXml}
        <w:p><w:pPr><w:spacing w:before="0" w:after="20"/></w:pPr></w:p>
      </w:tc>

      <!-- Cột 3: PHẦN III -->
      <w:tc>
        <w:tcPr>
          <w:tcW w:w="1600" w:type="pct"/>
          <w:tcBorders>
            <w:top w:val="single" w:sz="8" w:space="0" w:color="FCD34D"/>
            <w:left w:val="single" w:sz="8" w:space="0" w:color="FCD34D"/>
            <w:bottom w:val="single" w:sz="8" w:space="0" w:color="FCD34D"/>
            <w:right w:val="single" w:sz="8" w:space="0" w:color="FCD34D"/>
          </w:tcBorders>
          <w:shd w:val="clear" w:color="auto" w:fill="FFFBEB"/>
        </w:tcPr>
        ${buildStandardParagraphXml('PHẦN III (Trả lời ngắn)', '', {
          prefixColorHex: '78350F',
          underlinePrefix: true,
          spaceAfterTwips: 80,
          fontSizeHalfPt: 24,
        })}
        ${p3InnerTableXml}
        <w:p><w:pPr><w:spacing w:before="0" w:after="20"/></w:pPr></w:p>
      </w:tc>
    </w:tr>
  </w:tbl>${
    variant.answerKey.part4 && variant.answerKey.part4.length > 0
      ? '\n' +
        buildEssayGradingAndRubricTablesXml(
          variant.answerKey.part4,
          variant.answerKey.part3.length === 0 ? 'PHẦN III' : 'PHẦN IV'
        )
      : ''
  }`;
}

/**
 * Tách điểm số tự luận từ nội dung câu hỏi hoặc đáp án (ví dụ: "(1,0 điểm)", "(0.5đ)"), mặc định "1,00"
 */
function extractEssayPointLabel(questionText: string, answerText?: string): string {
  const combined = `${questionText || ''} ${answerText || ''}`;
  const match = combined.match(/\(?\s*(\d+[.,]\d+|\d+)\s*(?:điểm|đ)\s*\)?/i);
  if (match && match[1]) {
    return match[1].replace('.', ',');
  }
  return '1,00';
}

/**
 * Xây dựng Bảng Hướng dẫn chấm Tự luận chuẩn Bộ GD&ĐT + Bảng Rubric chấm điểm Tự luận
 */
function buildEssayGradingAndRubricTablesXml(
  p4Items: Array<{
    questionNumber: number;
    questionText: string;
    answer: string;
    hasExplicitAnswer: boolean;
  }>,
  essayRoman: string
): string {
  if (!p4Items || p4Items.length === 0) return '';

  const sectionHeadingXml = buildStandardParagraphXml(
    `${essayRoman}. TỰ LUẬN — HƯỚNG DẪN CHẤM CHI TIẾT`,
    '',
    {
      prefixColorHex: '1E3A8A',
      underlinePrefix: true,
      align: 'left',
      spaceBeforeTwips: 140,
      spaceAfterTwips: 60,
      fontSizeHalfPt: 24,
    }
  );

  // 1. BẢNG HƯỚNG DẪN CHẤM TỰ LUẬN CHUẨN BỘ GIÁO DỤC VÀ ĐÀO TẠO (Cột: Câu | Nội dung / Hướng dẫn chấm | Điểm)
  const gradingHeaderRowXml = `<w:tr>
    <w:trPr><w:tblHeader/></w:trPr>
    <w:tc>
      <w:tcPr>
        <w:tcW w:w="650" w:type="pct"/>
        <w:shd w:val="clear" w:color="auto" w:fill="1E3A8A"/>
        <w:vAlign w:val="center"/>
      </w:tcPr>
      <w:p>
        <w:pPr><w:jc w:val="center"/><w:spacing w:before="60" w:after="60"/></w:pPr>
        <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="FFFFFF"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr><w:t>Câu</w:t></w:r>
      </w:p>
    </w:tc>
    <w:tc>
      <w:tcPr>
        <w:tcW w:w="3650" w:type="pct"/>
        <w:shd w:val="clear" w:color="auto" w:fill="1E3A8A"/>
        <w:vAlign w:val="center"/>
      </w:tcPr>
      <w:p>
        <w:pPr><w:jc w:val="center"/><w:spacing w:before="60" w:after="60"/></w:pPr>
        <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="FFFFFF"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr><w:t>Nội dung / Đáp án - Hướng dẫn chấm</w:t></w:r>
      </w:p>
    </w:tc>
    <w:tc>
      <w:tcPr>
        <w:tcW w:w="700" w:type="pct"/>
        <w:shd w:val="clear" w:color="auto" w:fill="1E3A8A"/>
        <w:vAlign w:val="center"/>
      </w:tcPr>
      <w:p>
        <w:pPr><w:jc w:val="center"/><w:spacing w:before="60" w:after="60"/></w:pPr>
        <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="FFFFFF"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr><w:t>Điểm</w:t></w:r>
      </w:p>
    </w:tc>
  </w:tr>`;

  const gradingBodyRowsXml = p4Items
    .map((item, idx) => {
      const rowFill = idx % 2 === 0 ? 'FFFFFF' : 'F8FAFC';
      const pointStr = extractEssayPointLabel(item.questionText, item.answer);

      const qLines = item.questionText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

      const contentParas: string[] = [];
      contentParas.push(
        buildStandardParagraphXml(
          `Đề bài: `,
          qLines[0] || item.questionText,
          {
            prefixColorHex: '0F172A',
            align: 'left',
            spaceBeforeTwips: 30,
            spaceAfterTwips: qLines.length > 1 || (item.hasExplicitAnswer && item.answer.trim()) ? 20 : 30,
            fontSizeHalfPt: 24,
          }
        )
      );
      for (let i = 1; i < qLines.length; i++) {
        contentParas.push(
          buildStandardParagraphXml('', qLines[i], {
            align: 'left',
            spaceBeforeTwips: 10,
            spaceAfterTwips: 20,
            fontSizeHalfPt: 24,
          })
        );
      }

      if (item.hasExplicitAnswer && item.answer.trim()) {
        const ansLines = item.answer
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        contentParas.push(
          buildStandardParagraphXml(
            `Hướng dẫn chấm: `,
            ansLines[0] || item.answer,
            {
              prefixColorHex: 'DC2626',
              align: 'left',
              spaceBeforeTwips: 20,
              spaceAfterTwips: ansLines.length > 1 ? 15 : 30,
              fontSizeHalfPt: 24,
            }
          )
        );
        for (let i = 1; i < ansLines.length; i++) {
          contentParas.push(
            buildStandardParagraphXml('', ansLines[i], {
              align: 'left',
              spaceBeforeTwips: 10,
              spaceAfterTwips: i === ansLines.length - 1 ? 30 : 15,
              fontSizeHalfPt: 24,
            })
          );
        }
      }

      return `<w:tr>
        <w:trPr><w:cantSplit/></w:trPr>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="650" w:type="pct"/>
            <w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/>
            <w:vAlign w:val="center"/>
          </w:tcPr>
          <w:p>
            <w:pPr><w:jc w:val="center"/><w:spacing w:before="40" w:after="40"/></w:pPr>
            <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="1E3A8A"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr><w:t>Câu ${item.questionNumber}</w:t></w:r>
          </w:p>
        </w:tc>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="3650" w:type="pct"/>
            <w:shd w:val="clear" w:color="auto" w:fill="${rowFill}"/>
            <w:vAlign w:val="center"/>
          </w:tcPr>
          ${contentParas.join('\n')}
        </w:tc>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="700" w:type="pct"/>
            <w:shd w:val="clear" w:color="auto" w:fill="${rowFill}"/>
            <w:vAlign w:val="center"/>
          </w:tcPr>
          <w:p>
            <w:pPr><w:jc w:val="center"/><w:spacing w:before="40" w:after="40"/></w:pPr>
            <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="DC2626"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr><w:t>${escapeXml(pointStr)}</w:t></w:r>
          </w:p>
        </w:tc>
      </w:tr>`;
    })
    .join('\n');

  const gradingTableXml = `<w:tbl>
    <w:tblPr>
      <w:tblW w:w="5000" w:type="pct"/>
      <w:tblBorders>
        <w:top w:val="single" w:sz="8" w:space="0" w:color="1E3A8A"/>
        <w:left w:val="single" w:sz="8" w:space="0" w:color="1E3A8A"/>
        <w:bottom w:val="single" w:sz="8" w:space="0" w:color="1E3A8A"/>
        <w:right w:val="single" w:sz="8" w:space="0" w:color="1E3A8A"/>
        <w:insideH w:val="single" w:sz="4" w:space="0" w:color="94A3B8"/>
        <w:insideV w:val="single" w:sz="6" w:space="0" w:color="94A3B8"/>
      </w:tblBorders>
      <w:tblCellMar>
        <w:top w:w="60" w:type="dxa"/>
        <w:left w:w="80" w:type="dxa"/>
        <w:bottom w:w="60" w:type="dxa"/>
        <w:right w:w="80" w:type="dxa"/>
      </w:tblCellMar>
    </w:tblPr>
    ${gradingHeaderRowXml}
    ${gradingBodyRowsXml}
  </w:tbl>`;

  // 2. BẢNG RUBRIC CHẤM ĐIỂM TỰ LUẬN
  const rubricHeadingXml = buildStandardParagraphXml(
    `BẢNG RUBRIC ĐÁNH GIÁ VÀ CHẤM ĐIỂM TỰ LUẬN`,
    '',
    {
      prefixColorHex: '6D28D9',
      underlinePrefix: true,
      align: 'left',
      spaceBeforeTwips: 120,
      spaceAfterTwips: 60,
      fontSizeHalfPt: 24,
    }
  );

  const rubricHeaderRowXml = `<w:tr>
    <w:trPr><w:tblHeader/></w:trPr>
    <w:tc>
      <w:tcPr><w:tcW w:w="700" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="6D28D9"/><w:vAlign w:val="center"/></w:tcPr>
      <w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="50" w:after="50"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="FFFFFF"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>Câu / Tiêu chí</w:t></w:r></w:p>
    </w:tc>
    <w:tc>
      <w:tcPr><w:tcW w:w="1150" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="047857"/><w:vAlign w:val="center"/></w:tcPr>
      <w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="50" w:after="50"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="FFFFFF"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>Mức Đầy đủ (100%)</w:t></w:r></w:p>
    </w:tc>
    <w:tc>
      <w:tcPr><w:tcW w:w="1050" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="0284C7"/><w:vAlign w:val="center"/></w:tcPr>
      <w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="50" w:after="50"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="FFFFFF"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>Mức Khá (75%)</w:t></w:r></w:p>
    </w:tc>
    <w:tc>
      <w:tcPr><w:tcW w:w="1050" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="D97706"/><w:vAlign w:val="center"/></w:tcPr>
      <w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="50" w:after="50"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="FFFFFF"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>Mức Đạt (50%)</w:t></w:r></w:p>
    </w:tc>
    <w:tc>
      <w:tcPr><w:tcW w:w="1050" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="BE123C"/><w:vAlign w:val="center"/></w:tcPr>
      <w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="50" w:after="50"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="FFFFFF"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>Chưa đạt (0% - 25%)</w:t></w:r></w:p>
    </w:tc>
  </w:tr>`;

  const rubricBodyRowsXml = p4Items
    .map((item, idx) => {
      const rowFill = idx % 2 === 0 ? 'FFFFFF' : 'FAF5FF';
      const pointStr = extractEssayPointLabel(item.questionText, item.answer);
      const coreAnswerSummary =
        item.hasExplicitAnswer && item.answer.trim()
          ? `Đúng trọn vẹn nội dung hướng dẫn chấm (${item.answer.trim().slice(0, 120)}${item.answer.trim().length > 120 ? '...' : ''}), lập luận chặt chẽ, trình bày khoa học.`
          : 'Trình bày đầy đủ, chính xác tất cả các ý theo yêu cầu câu hỏi; lập luận chặt chẽ, công thức/thuật ngữ chuẩn xác.';

      return `<w:tr>
        <w:trPr><w:cantSplit/></w:trPr>
        <w:tc>
          <w:tcPr><w:tcW w:w="700" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="F3E8FF"/><w:vAlign w:val="center"/></w:tcPr>
          <w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="30" w:after="20"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="4C1D95"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>Câu ${item.questionNumber}</w:t></w:r></w:p>
          <w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="0" w:after="30"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:i/><w:color w:val="6D28D9"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>(${escapeXml(pointStr)} điểm)</w:t></w:r></w:p>
        </w:tc>
        <w:tc>
          <w:tcPr><w:tcW w:w="1150" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${rowFill}"/><w:vAlign w:val="center"/></w:tcPr>
          <w:p><w:pPr><w:jc w:val="left"/><w:spacing w:before="30" w:after="30"/></w:pPr>${buildRichScientificRunsAndMathXml(
            coreAnswerSummary,
            { fontSizeHalfPt: 22 }
          )}</w:p>
        </w:tc>
        <w:tc>
          <w:tcPr><w:tcW w:w="1050" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${rowFill}"/><w:vAlign w:val="center"/></w:tcPr>
          <w:p><w:pPr><w:jc w:val="left"/><w:spacing w:before="30" w:after="30"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>Đúng bản chất và các ý chính (đạt khoảng 3/4 yêu cầu), còn sai sót nhỏ về diễn đạt hoặc bước biến đổi phụ.</w:t></w:r></w:p>
        </w:tc>
        <w:tc>
          <w:tcPr><w:tcW w:w="1050" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${rowFill}"/><w:vAlign w:val="center"/></w:tcPr>
          <w:p><w:pPr><w:jc w:val="left"/><w:spacing w:before="30" w:after="30"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>Trình bày đúng được 1/2 số ý hoặc nêu đúng hướng giải/công thức trọng tâm nhưng kết quả cuối cùng chưa hoàn chỉnh.</w:t></w:r></w:p>
        </w:tc>
        <w:tc>
          <w:tcPr><w:tcW w:w="1050" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${rowFill}"/><w:vAlign w:val="center"/></w:tcPr>
          <w:p><w:pPr><w:jc w:val="left"/><w:spacing w:before="30" w:after="30"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>Làm sai hoàn toàn, bỏ trống hoặc chỉ nêu được một ý nhỏ rời rạc không đúng trọng tâm câu hỏi.</w:t></w:r></w:p>
        </w:tc>
      </w:tr>`;
    })
    .join('\n');

  const rubricTableXml = `<w:tbl>
    <w:tblPr>
      <w:tblW w:w="5000" w:type="pct"/>
      <w:tblBorders>
        <w:top w:val="single" w:sz="8" w:space="0" w:color="6D28D9"/>
        <w:left w:val="single" w:sz="8" w:space="0" w:color="6D28D9"/>
        <w:bottom w:val="single" w:sz="8" w:space="0" w:color="6D28D9"/>
        <w:right w:val="single" w:sz="8" w:space="0" w:color="6D28D9"/>
        <w:insideH w:val="single" w:sz="4" w:space="0" w:color="C4B5FD"/>
        <w:insideV w:val="single" w:sz="6" w:space="0" w:color="C4B5FD"/>
      </w:tblBorders>
      <w:tblCellMar>
        <w:top w:w="50" w:type="dxa"/>
        <w:left w:w="70" w:type="dxa"/>
        <w:bottom w:w="50" w:type="dxa"/>
        <w:right w:w="70" w:type="dxa"/>
      </w:tblCellMar>
    </w:tblPr>
    ${rubricHeaderRowXml}
    ${rubricBodyRowsXml}
  </w:tbl>`;

  return [sectionHeadingXml, gradingTableXml, rubricHeadingXml, rubricTableXml].join('\n');
}

/**
 * Tạo block XML nhúng hình ảnh Mã QR (DrawingML Inline Image) vào cuối trang đáp án trong Word
 */
function buildEmbeddedQrDrawingXml(relId: string, examCode: string): string {
  const extentEmu = 1520000;
  const extentYEmu = 1680000;
  const uid = Math.floor(Math.random() * 50000) + 200;
  return `<w:p>
    <w:pPr>
      <w:spacing w:before="80" w:after="60"/>
      <w:jc w:val="center"/>
    </w:pPr>
    <w:r>
      <w:drawing>
        <wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
          <wp:extent cx="${extentEmu}" cy="${extentYEmu}"/>
          <wp:docPr id="${uid}" name="QR_Code_${escapeXml(examCode)}"/>
          <a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
            <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
              <pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
                <pic:nvPicPr>
                  <pic:cNvPr id="${uid + 1}" name="qr_${escapeXml(examCode)}.png"/>
                  <pic:cNvPicPr/>
                </pic:nvPicPr>
                <pic:blipFill>
                  <a:blip r:embed="${relId}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/>
                  <a:stretch><a:fillRect/></a:stretch>
                </pic:blipFill>
                <pic:spPr>
                  <a:xfrm>
                    <a:off x="0" y="0"/>
                    <a:ext cx="${extentEmu}" cy="${extentYEmu}"/>
                  </a:xfrm>
                  <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
                </pic:spPr>
              </pic:pic>
            </a:graphicData>
          </a:graphic>
        </wp:inline>
      </w:drawing>
    </w:r>
  </w:p>`;
}

/**
 * Định dạng tên môn thi sang dạng chữ thường thanh lịch sư phạm (Ví dụ: SINH HỌC -> Sinh học)
 */
export function formatPedagogicalSubject(raw: string): string {
  if (!raw) return 'Sinh học';
  const clean = raw.trim();
  const lower = clean.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

/**
 * Tạo block XML nhúng hình ảnh/sơ đồ/đồ thị bài tập vào tệp Word:
 * - Bắt buộc hiển thị dạng In Line with Text (<wp:inline>) trên một dòng riêng biệt, căn giữa (<w:jc w:val="center"/>)
 * - Giữ nguyên 100% tỷ lệ khung hình gốc (aspect ratio) để không bị méo hình hay đè lên chữ khi trộn đề
 * - Gắn thẻ định danh [HINH_ANH_CAU_X] vào thuộc tính descr/name của đối tượng DrawingML
 */
/**
 * Tính kích thước hiển thị (twips) của 1 ảnh khi xuất bản, tôn trọng KÍCH
 * THƯỚC + TỈ LỆ THẬT của ảnh (sửa lỗi "vỡ công thức": bản cũ ép mọi ảnh về
 * tối thiểu 1800 twips và tỉ lệ mặc định 1.5 khi thiếu dữ liệu -> công thức
 * nhỏ bị phình to và kéo giãn sai tỉ lệ).
 * Thứ tự ưu tiên: kích thước đã lưu trên ảnh -> đọc trực tiếp từ SVG -> mặc định hình lớn.
 * 1 Twip = 635 EMUs. Giới hạn chiều rộng tối đa ~5400 Twips để vừa khung trang A4.
 */
function computeImageExtentTwips(img: ExamImageAttachment): {
  wTwips: number;
  hTwips: number;
} {
  const svgSize = parseSvgIntrinsicSize(img.dataUrl);
  const aspect =
    img.aspectRatio && img.aspectRatio > 0.1
      ? img.aspectRatio
      : svgSize.aspectRatio
      ? svgSize.aspectRatio
      : img.widthTwips && img.heightTwips && img.heightTwips > 0
      ? img.widthTwips / img.heightTwips
      : 1.5;

  // KHUÔN CỠ ẢNH CHUNG MỌI MÔN (thầy chốt 20/11/2026): ưu tiên tuyệt đối
  // kích thước HIỂN THỊ GỐC (img.widthTwips đọc từ extent của file nguồn —
  // đồ thị trong đề gốc chỉ ~1/4–1/3 bề ngang vùng chữ). Trần an toàn trang
  // 5400 twips. Khi KHÔNG có bất kỳ kích thước gốc nào mới dùng mặc định vừa
  // phải 3000 twips (~53mm) thay cho 4500 cũ vốn làm hình phình to.
  const knownWTwips =
    img.widthTwips && img.widthTwips > 0 ? img.widthTwips : svgSize.widthTwips;
  const rawWTwips = knownWTwips && knownWTwips > 0 ? knownWTwips : 3000;
  // Biểu đồ Word gốc (chartN.svg do bộ đọc vẽ lại): cỡ gốc trong đề thường
  // ~15cm bề ngang, ép về trần ảnh thường 5400 twips thì chữ/số liệu quá nhỏ
  // không đọc được — cho riêng biểu đồ trần 8500 twips (~15cm, vừa vùng chữ).
  const isWordChart = /chart\d+\.svg$/i.test(img.fileName || '');
  const clampedWTwips = Math.min(isWordChart ? 8500 : 5400, Math.max(60, rawWTwips));
  let clampedHTwips = Math.round(clampedWTwips / aspect);
  if (clampedHTwips > 4000) {
    clampedHTwips = 4000;
  }
  const finalWTwips = Math.round(clampedHTwips * aspect);
  return { wTwips: finalWTwips, hTwips: clampedHTwips };
}

/**
 * Tìm vị trí chèn của một ảnh trong văn bản chủ sở hữu theo cặp neo
 * {before, after} ghi ở tầng đọc file: ưu tiên khớp đoạn chữ ngay trước ảnh
 * (thử lần lượt toàn đoạn, rồi hậu tố 24/16/10 ký tự cuối vì văn bản có thể
 * đã qua khâu chuẩn hóa ký hiệu); không có `before` thì dùng điểm bắt đầu
 * của `after`. Không tìm thấy -> -1 (ảnh xuất theo cách cũ, không đoán bừa).
 */
function findInlineAnchorPosition(
  text: string,
  before: string,
  after: string,
  fromIdx: number
): number {
  const b = (before || '').trim();
  const a = (after || '').trim();
  if (b) {
    const candidates = [b, b.slice(-24), b.slice(-16), b.slice(-10)].filter(
      (c, i, arr) => c.length >= 4 && arr.indexOf(c) === i
    );
    for (const cand of candidates) {
      const idx = text.indexOf(cand, fromIdx);
      if (idx >= 0) return idx + cand.length;
    }
    return -1;
  }
  if (a) {
    const probe = a.slice(0, Math.min(16, a.length));
    if (probe.length >= 4) {
      const idx = text.indexOf(probe, fromIdx);
      if (idx >= 0) return idx;
    }
  }
  return -1;
}

/**
 * Giải quyết danh sách InlineImagePlacement thành vị trí ký tự cụ thể trong
 * `text`, giữ đúng thứ tự gốc của ảnh. Ảnh không có placement hoặc không neo
 * được vào văn bản thì không có trong kết quả (người gọi tự xuất chúng theo
 * cách cũ ở khối ảnh dưới thân).
 */
function resolveInlineImagePositions(
  text: string,
  placements: InlineImagePlacement[] | undefined,
  images: ExamImageAttachment[] | undefined
): Array<{ img: ExamImageAttachment; position: number }> {
  if (!placements || placements.length === 0 || !images || images.length === 0) {
    return [];
  }
  const byId = new Map(images.map((im) => [im.id, im]));
  const resolved: Array<{ img: ExamImageAttachment; position: number }> = [];
  let cursor = 0;
  for (const pl of placements) {
    const img = byId.get(pl.imageId);
    if (!img) continue;
    const pos = findInlineAnchorPosition(text, pl.before, pl.after, cursor);
    if (pos >= 0) {
      resolved.push({ img, position: pos });
      cursor = pos;
    }
  }
  return resolved.sort((x, y) => x.position - y.position);
}

/**
 * Xen run ảnh inline vào văn bản tại các vị trí đã giải quyết: văn bản được
 * cắt thành các đoạn quanh vị trí ảnh, mỗi đoạn chữ đi qua `renderText` của
 * người gọi (giữ nguyên định dạng/công thức của đoạn đó). Trả null khi không
 * có điểm chèn hợp lệ nào.
 */
function interleaveInlineImageRuns(
  text: string,
  points: Array<{ position: number; xml: string }>,
  renderText: (segment: string) => string
): string | null {
  const valid = points
    .filter((p) => p.position >= 0 && p.position <= text.length)
    .sort((a, b) => a.position - b.position);
  if (valid.length === 0) return null;
  const parts: string[] = [];
  let last = 0;
  for (const p of valid) {
    if (p.position > last) {
      parts.push(renderText(text.slice(last, p.position)));
    }
    parts.push(p.xml);
    last = Math.max(last, p.position);
  }
  if (last < text.length) {
    parts.push(renderText(text.slice(last)));
  }
  return parts.join('\n');
}

/**
 * Tạo RUN ảnh inline (<w:r><w:drawing>...) để nhúng ảnh NGAY TRONG DÒNG của
 * đoạn văn — dùng cho ảnh công thức/hình nhỏ thuộc về một phương án hoặc ý
 * con: nội dung nằm ngay sau nhãn A./B./C./D. như đề gốc, tuyệt đối không
 * tách thành đoạn riêng canh giữa (nguyên nhân bản xuất cũ bị "xếp dọc +
 * công thức lạc tuốt sang phải" và phình trang).
 */
function buildInlineImageRunXml(
  relId: string,
  img: ExamImageAttachment,
  questionNumber: number
): string {
  const { wTwips, hTwips } = computeImageExtentTwips(img);
  const cx = wTwips * 635;
  const cy = hTwips * 635;
  const tagLabel = img.tagId || `[HINH_ANH_CAU_${questionNumber}]`;
  const docPrId = Math.floor(Math.random() * 80000) + 1000;

  return `<w:r>
      <w:drawing>
        <wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
          <wp:extent cx="${cx}" cy="${cy}"/>
          <wp:effectExtent l="0" t="0" r="0" b="0"/>
          <wp:docPr id="${docPrId}" name="${escapeXml(tagLabel)}" descr="${escapeXml(
    (img.caption || 'Hình minh họa').replace(/\[HINH_ANH_CAU[^\]]*\]/g, '').trim() ||
      'Hình minh họa'
  )}"/>
          <wp:cNvGraphicFramePr>
            <a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/>
          </wp:cNvGraphicFramePr>
          <a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
            <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
              <pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
                <pic:nvPicPr>
                  <pic:cNvPr id="${docPrId + 1}" name="img_${escapeXml(img.id)}.png" descr="${escapeXml(
    tagLabel
  )}"/>
                  <pic:cNvPicPr>
                    <a:picLocks noChangeAspect="1" noChangeArrowheads="1"/>
                  </pic:cNvPicPr>
                </pic:nvPicPr>
                <pic:blipFill>
                  <a:blip r:embed="${relId}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/>
                  <a:stretch><a:fillRect/></a:stretch>
                </pic:blipFill>
                <pic:spPr bwMode="auto">
                  <a:xfrm>
                    <a:off x="0" y="0"/>
                    <a:ext cx="${cx}" cy="${cy}"/>
                  </a:xfrm>
                  <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
                </pic:spPr>
              </pic:pic>
            </a:graphicData>
          </a:graphic>
        </wp:inline>
      </w:drawing>
    </w:r>`;
}

function buildQuestionImageDrawingXml(
  relId: string,
  img: ExamImageAttachment,
  questionNumber: number,
  keepNext: boolean = true
): string {
  const { wTwips, hTwips } = computeImageExtentTwips(img);
  const cx = wTwips * 635;
  const cy = hTwips * 635;
  const tagLabel = img.tagId || `[HINH_ANH_CAU_${questionNumber}]`;
  const docPrId = Math.floor(Math.random() * 80000) + 1000;

  return `<w:p>
    <w:pPr>
      <w:widowControl w:val="0"/>
      <w:keepLines/>
      ${keepNext ? '<w:keepNext/>' : ''}
      <w:spacing w:before="60" w:after="60"/>
      <w:jc w:val="center"/>
    </w:pPr>
    <w:r>
      <w:drawing>
        <wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
          <wp:extent cx="${cx}" cy="${cy}"/>
          <wp:effectExtent l="0" t="0" r="0" b="0"/>
          <wp:docPr id="${docPrId}" name="${escapeXml(tagLabel)}" descr="${escapeXml(
    // Gỡ thẻ nội bộ [HINH_ANH_CAU_X] khỏi descr: bộ đọc file của chính app
    // từng hiểu nhầm descr chứa thẻ này (có dấu _) + chữ "Câu N" thành một
    // câu hỏi mới khi giáo viên nạp lại file đã xuất -> tách thừa hàng
    // loạt câu ma. descr chỉ nên là chú thích người đọc được.
    (img.caption || 'Hình minh họa').replace(/\[HINH_ANH_CAU[^\]]*\]/g, '').trim() ||
      'Hình minh họa'
  )}"/>
          <wp:cNvGraphicFramePr>
            <a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/>
          </wp:cNvGraphicFramePr>
          <a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
            <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
              <pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
                <pic:nvPicPr>
                  <pic:cNvPr id="${docPrId + 1}" name="img_${escapeXml(img.id)}.png" descr="${escapeXml(
    tagLabel
  )}"/>
                  <pic:cNvPicPr>
                    <a:picLocks noChangeAspect="1" noChangeArrowheads="1"/>
                  </pic:cNvPicPr>
                </pic:nvPicPr>
                <pic:blipFill>
                  <a:blip r:embed="${relId}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/>
                  <a:stretch><a:fillRect/></a:stretch>
                </pic:blipFill>
                <pic:spPr bwMode="auto">
                  <a:xfrm>
                    <a:off x="0" y="0"/>
                    <a:ext cx="${cx}" cy="${cy}"/>
                  </a:xfrm>
                  <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
                </pic:spPr>
              </pic:pic>
            </a:graphicData>
          </a:graphic>
        </wp:inline>
      </w:drawing>
    </w:r>
  </w:p>`;
}

/**
 * Chuyển đổi mọi định dạng ảnh (kể cả SVG và URI) sang dạng ảnh PNG chuẩn bitmap 300 DPI
 * để Microsoft Word / Office 365 hiển thị 100% hình vẽ, sơ đồ, đồ thị mà không bị ô vuông trắng hay báo lỗi.
 */
export async function convertImageToStandardPngDataUrl(dataUrl: string): Promise<string> {
  if (!dataUrl) return dataUrl;
  if (!dataUrl.startsWith('data:image/svg+xml') && dataUrl.startsWith('data:image/png;base64,')) {
    return dataUrl;
  }
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return dataUrl;
  }
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const naturalW = img.naturalWidth || img.width || 800;
        const naturalH = img.naturalHeight || img.height || 600;
        // Đảm bảo độ nét cao >= 300 DPI (chiều ngang tối thiểu 1200px)
        const scale = naturalW < 1200 ? 1200 / naturalW : 1.0;
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(naturalW * scale);
        canvas.height = Math.round(naturalH * scale);
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(dataUrl);
          return;
        }
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const png = canvas.toDataURL('image/png', 1.0);
        resolve(png);
      } catch (err) {
        console.warn('Could not rasterize image to PNG:', err);
        resolve(dataUrl);
      }
    };
    img.onerror = () => {
      resolve(dataUrl);
    };
    img.src = dataUrl;
  });
}

/**
 * Chuẩn hoá 1 ảnh trước khi nhúng vào file xuất:
 * - Ảnh raster không phải SVG: thử giải mã thật bằng thẻ Image của trình
 *   duyệt. Ảnh nào trình duyệt không đọc được (JPEG-XR đội lốt PNG, dữ liệu
 *   hỏng...) thì Word/LibreOffice cũng không hiển thị được -> trả null để
 *   khâu gom ảnh loại bỏ, tránh "ảnh ma" chiếm trang.
 * - Ảnh SVG (công thức MathType đã chuyển đổi) đi qua bộ rasterize sẵn có.
 */
async function standardizeImageForExport(
  dataUrl: string
): Promise<string | null> {
  if (!dataUrl) return null;
  if (typeof window === 'undefined' || typeof Image === 'undefined') {
    return convertImageToStandardPngDataUrl(dataUrl);
  }
  if (!dataUrl.startsWith('data:image/svg+xml')) {
    const decodable = await new Promise<boolean>((resolve) => {
      const probe = new Image();
      probe.onload = () => resolve(true);
      probe.onerror = () => resolve(false);
      probe.src = dataUrl;
    });
    if (!decodable) return null;
  }
  return convertImageToStandardPngDataUrl(dataUrl);
}

/**
 * Gom toàn bộ ảnh đính kèm từ danh sách câu hỏi và tạo bản đồ quan hệ rId (chuẩn hóa sang PNG 300 DPI).
 * Thu thập ở CẢ BA cấp: ảnh của phần dẫn (q.images), ảnh của từng PHƯƠNG ÁN Phần I
 * (options[].images — đồ thị/hình vẽ làm phương án, rất phổ biến ở môn Toán) và
 * ảnh của từng Ý CON Phần II (subItems[].images). Trước đây chỉ thu ảnh phần dẫn
 * nên mọi phương án là hình đều bị rơi ảnh khi xuất các mã đề đã trộn.
 */
async function collectImagesAndBuildRelMap(questions: ExamQuestion[]): Promise<{
  imagesToEmbed: Array<{ relId: string; dataUrl: string; fileName: string }>;
  imageRelMap: Map<string, string>;
}> {
  const imagesToEmbed: Array<{ relId: string; dataUrl: string; fileName: string }> = [];
  const imageRelMap = new Map<string, string>();
  let imgIndex = 1;

  const collectOne = async (img: ExamImageAttachment) => {
    if (!imageRelMap.has(img.id) && !imageRelMap.has(img.dataUrl)) {
      const pngDataUrl = await standardizeImageForExport(img.dataUrl);
      // Ảnh hỏng/không giải mã được (điển hình: bản sao JPEG-XR bị gán nhãn
      // PNG mà bộ đọc gom nhầm từ file gốc MathType) -> BỎ HẲN, không nhúng:
      // nhúng mù sẽ tạo "ảnh ma" vô hình nhưng chiếm chỗ, đẩy nội dung và
      // phình số trang. Bản sao hiển thị được của cùng hình vẫn được giữ.
      if (!pngDataUrl) {
        return;
      }
      const relId = `rIdImg${imgIndex++}`;
      const fileName = `figure_${imgIndex - 1}.png`;
      imagesToEmbed.push({
        relId,
        dataUrl: pngDataUrl,
        fileName,
      });
      imageRelMap.set(img.id, relId);
      imageRelMap.set(img.dataUrl, relId);
    }
  };

  for (const q of questions) {
    if (q.images && q.images.length > 0) {
      for (const img of q.images) {
        await collectOne(img);
      }
    }
    if (q.options && q.options.length > 0) {
      for (const opt of q.options) {
        if (opt.images && opt.images.length > 0) {
          for (const img of opt.images) {
            await collectOne(img);
          }
        }
      }
    }
    if (q.subItems && q.subItems.length > 0) {
      for (const sub of q.subItems) {
        if (sub.images && sub.images.length > 0) {
          for (const img of sub.images) {
            await collectOne(img);
          }
        }
      }
    }
  }

  return { imagesToEmbed, imageRelMap };
}

/**
 * Làm sạch tuyệt đối văn bản câu hỏi/phương án khi xuất ĐỀ THI cho học sinh:
 * Loại bỏ hoàn toàn mọi phần Đáp án, Hướng dẫn chấm, Lời giải, Thang điểm còn sót lại
 * (Chỉ xuất đáp án ở Bảng đáp án chung).
 */
function stripAnswerAndSolutionFromExamText(rawText: string): string {
  if (!rawText) return '';
  let cleaned = rawText.trim();
  const inlineSolIdx = cleaned.search(
    /(?:^|\r?\n|\s{2,}|\.\s+)(?:[*#•+\-–—\s])*(?:Đáp\s*án(?:\s*tự\s*luận|\s*chi\s*tiết|\s*đúng|\s*là)?|Đáp\s*số|ĐS|Lời\s*giải(?:\s*chi\s*tiết)?|Hướng\s*dẫn(?:\s*chấm|\s*giải|\s*trả\s*lời)?|HDC|HDG|Thang\s*điểm|Biểu\s*điểm|Gợi\s*ý\s*đáp\s*án|Đáp\s*án\s*gợi\s*ý|Gợi\s*ý\s*trả\s*lời|Gợi\s*ý\s*làm\s*bài)\s*[:=.\-–—]/i
  );
  if (inlineSolIdx >= 0) {
    cleaned = cleaned.slice(0, inlineSolIdx).trim();
  }
  // Xóa các dòng bắt đầu bằng Lời giải / Hướng dẫn chấm / Đáp án nếu nằm ở dòng riêng
  cleaned = cleaned
    .split(/\r?\n/)
    .filter(
      (line) =>
        !/^\s*(?:[*#•+\-–—\s])*(?:Đáp\s*án|Đáp\s*số|ĐS|Lời\s*giải|Hướng\s*dẫn(?:\s*chấm|\s*giải|\s*trả\s*lời)?|HDC|HDG|Giải\s*chi\s*tiết|Thang\s*điểm|Biểu\s*điểm|Gợi\s*ý\s*đáp\s*án|Đáp\s*án\s*gợi\s*ý|Gợi\s*ý\s*trả\s*lời|Gợi\s*ý\s*làm\s*bài)\b/i.test(
          line.trim()
        )
    )
    .join('\n')
    .trim();
  // Cắt nhãn đáp án Đúng/Sai dạng chữ đầy đủ trong ngoặc ở cuối câu/ý
  // ([Đúng]/[Sai], (Đúng)/(Sai), [đúng]/[sai]...) — đây là dấu hiệu đáp án
  // của giáo viên, chỉ được ở bảng đáp án, không lộ trong đề học sinh.
  cleaned = cleaned
    .replace(/[\[(]\s*(?:Đúng|Sai|True|False)\s*[\])]\s*\.?$/i, '')
    .trim();
  return cleaned || rawText.trim();
}

/**
 * Tạo nội dung body XML cho 1 bộ câu hỏi ĐỀ THI:
 * - Bắt buộc dùng Times New Roman 12pt, canh trái (left), tự động co dãn đều đẹp mắt
 * - TUYỆT ĐỐI KHÔNG XUẤT PHẦN ĐÁP ÁN, HƯỚNG DẪN CHẤM, LỜI GIẢI TRONG ĐỀ THI (Chỉ xuất theo Bảng đáp án chung)
 * - Công thức Toán/Lý xuất dưới dạng chuẩn Office Math (<m:oMath>)
 * - Ký hiệu Hóa học xuất chỉ số trên/dưới (<w:vertAlign>) và mũi tên phản ứng chuẩn
 * - Bảng dữ liệu / bảng ghép đôi xuất dưới dạng Word Table (<w:tbl>) giữ nguyên ô gộp & căn lề
 * - Hình ảnh / sơ đồ / đồ thị xuất dạng In Line with Text (<wp:inline>) căn giữa trên dòng riêng biệt
 */
function buildQuestionsBodyXml(
  questions: ExamQuestion[],
  config: ShuffleConfig,
  highlightCorrectAnswers: boolean = false,
  _includeSolutions: boolean = false,
  imageRelMap?: Map<string, string>
): string {
  // Chạy Khâu kiểm duyệt cuối (Final Validation Gate) để vá rỗng & bảo toàn 100% công thức
  const cleanQuestions = runFinalValidationGateAndRepair(questions);

  const part1 = cleanQuestions.filter((q) => q.part === 'PART_1');
  const part2 = cleanQuestions.filter((q) => q.part === 'PART_2');
  const part3 = cleanQuestions.filter((q) => q.part === 'PART_3');
  const part4 = cleanQuestions.filter((q) => q.part === 'PART_4');

  const blocks: string[] = [];

  /**
   * Dựng các khối ảnh của MỘT câu/ý theo đúng thứ tự gốc:
   * - Ảnh NHỎ (mảnh công thức: cao <= 500 twips, rộng <= 2200 twips) được gom
   *   INLINE thành một dòng ngay dưới phần dẫn, theo đúng thứ tự — thay vì mỗi
   *   ảnh một đoạn canh giữa xếp chồng (bản cũ làm Phần III phình thêm cả
   *   chục đoạn "mảnh công thức lạc chỗ" và tốn ~1/3 trang mỗi đề).
   * - Ảnh LỚN (đồ thị, sơ đồ, hình vẽ) giữ đoạn riêng canh giữa như đề gốc.
   * - Xích keepNext: mọi khối trong cùng câu giữ dính với khối kế tiếp của
   *   chính câu đó; khối cuối cùng chỉ giữ dính sang câu sau khi
   *   chainLastBlock = true (Phần I/II — còn phương án/ý con theo sau).
   */
  const buildImageBlocksXml = (
    images: ExamImageAttachment[],
    questionNumber: number,
    chainLastBlock: boolean
  ): string[] => {
    if (!imageRelMap || !images || images.length === 0) return [];
    type PendingBlock =
      | { kind: 'strip'; runs: string[] }
      | { kind: 'large'; relId: string; img: ExamImageAttachment };
    const pending: PendingBlock[] = [];
    let strip: PendingBlock | null = null;
    const spaceRunXml = `<w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr><w:t xml:space="preserve"> </w:t></w:r>`;
    for (const img of images) {
      const rId = imageRelMap.get(img.id) || imageRelMap.get(img.dataUrl);
      if (!rId) continue;
      const ext = computeImageExtentTwips(img);
      const isSmallFormula = ext.hTwips <= 500 && ext.wTwips <= 2200;
      if (isSmallFormula) {
        if (!strip) {
          strip = { kind: 'strip', runs: [] };
          pending.push(strip);
        }
        if (strip.runs.length > 0) strip.runs.push(spaceRunXml);
        strip.runs.push(buildInlineImageRunXml(rId, img, questionNumber));
      } else {
        strip = null;
        pending.push({ kind: 'large', relId: rId, img });
      }
    }
    return pending.map((b, idx) => {
      const keepNext = chainLastBlock || idx < pending.length - 1;
      if (b.kind === 'strip') {
        return `<w:p>
    <w:pPr>
      <w:widowControl w:val="0"/>
      <w:keepLines/>
      ${keepNext ? '<w:keepNext/>' : ''}
      <w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/>
      <w:jc w:val="left"/>
    </w:pPr>
    ${b.runs.join('\n')}
  </w:p>`;
      }
      return buildQuestionImageDrawingXml(
        b.relId,
        b.img,
        questionNumber,
        keepNext
      );
    });
  };

  /**
   * Dựng run ảnh INLINE cho một chủ sở hữu (thân câu / ý con) từ placements
   * đã ghi ở tầng đọc file: chỉ ảnh NHỎ (mảnh công thức, cùng ngưỡng phân
   * loại với buildImageBlocksXml) mới được xen vào giữa câu; ảnh lớn (đồ
   * thị/sơ đồ) vẫn đi đường khối riêng canh giữa. Trả kèm tập id ảnh đã
   * inline để khối ảnh dưới thân loại chúng ra (tránh in trùng 2 lần).
   */
  const buildInlineRunsForOwner = (
    ownerText: string,
    placements: InlineImagePlacement[] | undefined,
    images: ExamImageAttachment[] | undefined,
    questionNumber: number
  ): { runs: Array<{ position: number; xml: string }>; inlinedIds: Set<string> } => {
    const inlinedIds = new Set<string>();
    if (!imageRelMap || !images || images.length === 0) {
      return { runs: [], inlinedIds };
    }
    const runs: Array<{ position: number; xml: string }> = [];
    for (const r of resolveInlineImagePositions(ownerText, placements, images)) {
      const ext = computeImageExtentTwips(r.img);
      const isSmallFormula = ext.hTwips <= 500 && ext.wTwips <= 2200;
      if (!isSmallFormula) continue;
      const rId = imageRelMap.get(r.img.id) || imageRelMap.get(r.img.dataUrl);
      if (!rId) continue;
      runs.push({
        position: r.position,
        xml: buildInlineImageRunXml(rId, r.img, questionNumber),
      });
      inlinedIds.add(r.img.id);
    }
    return { runs, inlinedIds };
  };

  const appendQuestionTablesAndImages = (
    q: ExamQuestion,
    keepImagesWithNext: boolean = true,
    excludeImageIds?: Set<string>
  ) => {
    // 1. Nhúng bảng dữ liệu / bảng ghép đôi Cột A - Cột B thuộc phần dẫn câu hỏi (nếu có)
    if (q.stemTables && q.stemTables.length > 0) {
      for (const tbl of q.stemTables) {
        const tblXml = buildStructuredStemTableXml(tbl);
        if (tblXml) {
          blocks.push(tblXml);
        }
      }
    }
    // 2. Nhúng ảnh của phần dẫn: mảnh công thức gom inline, hình lớn đoạn riêng
    // (ảnh nhỏ đã được xen vào giữa thân câu thì loại khỏi khối này)
    if (q.images && q.images.length > 0 && imageRelMap) {
      const restImages = excludeImageIds
        ? q.images.filter((im) => !excludeImageIds.has(im.id))
        : q.images;
      if (restImages.length > 0) {
        blocks.push(
          ...buildImageBlocksXml(restImages, q.displayIndex, keepImagesWithNext)
        );
      }
    }
  };

  if (part1.length > 0) {
    blocks.push(
      buildStandardParagraphXml(
        `PHẦN I. Câu trắc nghiệm nhiều phương án lựa chọn. `,
        `Thí sinh trả lời từ câu ${part1[0].displayIndex} đến câu ${part1[part1.length - 1].displayIndex}. Mỗi câu hỏi thí sinh chỉ chọn một phương án.`,
        {
          keepNext: true,
          keepLines: true,
          align: 'left',
          spaceBeforeTwips: 100,
          spaceAfterTwips: 60,
          fontSizeHalfPt: 24,
          lineTwips: 276,
          prefixColorHex: '0000FF',
          bodyColorHex: '0000FF',
          boldBody: true,
        }
      )
    );
    for (const q of part1) {
      const cleanStem = stripAnswerAndSolutionFromExamText(q.stemText);
      const stemInline = buildInlineRunsForOwner(
        cleanStem,
        q.stemInlineImages,
        q.images,
        q.displayIndex
      );
      blocks.push(
        buildStandardParagraphXml(`Câu ${q.displayIndex}. `, cleanStem, {
          keepNext: true,
          keepLines: true,
          align: 'left',
          spaceBeforeTwips: 120,
          spaceAfterTwips: 0,
          fontSizeHalfPt: 24,
          lineTwips: 276,
          prefixColorHex: '0000FF',
          formulaLatex: q.formulaLatex,
          rawFormulaOmmlXml: q.rawFormulaOmmlXml,
          inlineImageRuns: stemInline.runs,
        })
      );
      appendQuestionTablesAndImages(q, true, stemInline.inlinedIds);

      if (q.options && q.options.length > 0) {
        const sanitizedOptions = q.options.map((opt) => ({
          ...opt,
          text: stripAnswerAndSolutionFromExamText(opt.text),
        }));
        const layout =
          config.layoutOverride === 'AUTO'
            ? computeExportOptionLayout(sanitizedOptions, imageRelMap)
            : config.layoutOverride;
        blocks.push(
          buildPart1OptionsWithTabStopsXml(
            sanitizedOptions,
            layout,
            highlightCorrectAnswers,
            imageRelMap
          )
        );
      }
    }
  }

  if (part2.length > 0) {
    blocks.push(
      buildStandardParagraphXml(
        `PHẦN II. Câu trắc nghiệm đúng sai. `,
        `Thí sinh trả lời từ câu ${part2[0].displayIndex} đến câu ${part2[part2.length - 1].displayIndex}. Trong mỗi ý a), b), c), d) ở mỗi câu, thí sinh chọn đúng hoặc sai.`,
        {
          keepNext: true,
          keepLines: true,
          align: 'left',
          spaceBeforeTwips: 140,
          spaceAfterTwips: 60,
          fontSizeHalfPt: 24,
          lineTwips: 276,
          prefixColorHex: '0000FF',
          bodyColorHex: '0000FF',
          boldBody: true,
        }
      )
    );
    for (const q of part2) {
      const cleanStem = stripAnswerAndSolutionFromExamText(q.stemText);
      const stemInline = buildInlineRunsForOwner(
        cleanStem,
        q.stemInlineImages,
        q.images,
        q.displayIndex
      );
      blocks.push(
        buildStandardParagraphXml(`Câu ${q.displayIndex}. `, cleanStem, {
          keepNext: true,
          keepLines: true,
          align: 'left',
          spaceBeforeTwips: 120,
          spaceAfterTwips: 0,
          fontSizeHalfPt: 24,
          lineTwips: 276,
          prefixColorHex: '0000FF',
          formulaLatex: q.formulaLatex,
          rawFormulaOmmlXml: q.rawFormulaOmmlXml,
          inlineImageRuns: stemInline.runs,
        })
      );
      appendQuestionTablesAndImages(q, true, stemInline.inlinedIds);

      const subs = q.subItems || [];
      for (let sIdx = 0; sIdx < subs.length; sIdx++) {
        const sub = subs[sIdx];
        const isLast = sIdx === subs.length - 1;
        // Cắt thêm nhãn đáp án dạng 1 ký tự ở cuối ý Đúng/Sai ((Đ)/(S), [Đ]/[S])
        // — phòng phiên đã lưu từ trước còn sót nhãn trong thân ý.
        const cleanSubText = stripAnswerAndSolutionFromExamText(sub.text)
          .replace(/[\[(]\s*(?:Đ|S)\s*[\])]\s*\.?$/i, '')
          .trim();
        const isMarkedTrue = highlightCorrectAnswers && sub.isTrue;
        // Đề gốc/bản giáo viên: KHÔNG in nhãn [Đúng]/[Sai] sau mỗi ý nữa
        // (thầy chốt 17:44 ngày 05/12/2026) — ý đúng được đánh dấu bằng
        // gạch chân + tô đỏ ký tự a/b/c/d (highlightOnlyFirstCharOfPrefix),
        // ý sai để bình thường. Đáp án giữ nguyên từ nhãn file gốc.
        const displaySubText = cleanSubText;

        const subInline = buildInlineRunsForOwner(
          cleanSubText,
          sub.inlineImages,
          sub.images,
          q.displayIndex
        );
        blocks.push(
          buildStandardParagraphXml(`${sub.currentLabel}) `, displaySubText, {
            hangingIndent: false,
            keepNext: !isLast,
            keepLines: true,
            highlightOnlyFirstCharOfPrefix: isMarkedTrue,
            underlinePrefix: false,
            underlineBody: false,
            redBody: false,
            align: 'left',
            spaceBeforeTwips: 0,
            spaceAfterTwips: 0,
            fontSizeHalfPt: 24,
            lineTwips: 240,
            prefixColorHex: '0000FF',
            inlineImageRuns: subInline.runs,
          })
        );

        // Ảnh còn lại của ý con này (chưa xen được vào giữa ý): mảnh công
        // thức gom inline thành một dòng ngay dưới ý đó, hình lớn giữ đoạn
        // riêng. Ý cuối không xích sang câu/phần kế tiếp (tránh kéo cả phần
        // sau sang trang mới).
        if (sub.images && sub.images.length > 0 && imageRelMap) {
          const restSubImages = sub.images.filter(
            (im) => !subInline.inlinedIds.has(im.id)
          );
          if (restSubImages.length > 0) {
            blocks.push(
              ...buildImageBlocksXml(restSubImages, q.displayIndex, !isLast)
            );
          }
        }
      }
    }
  }

  if (part3.length > 0) {
    blocks.push(
      buildStandardParagraphXml(
        `PHẦN III. Câu trắc nghiệm trả lời ngắn. `,
        `Thí sinh trả lời từ câu ${part3[0].displayIndex} đến câu ${part3[part3.length - 1].displayIndex}.`,
        {
          keepNext: true,
          keepLines: true,
          align: 'left',
          spaceBeforeTwips: 140,
          spaceAfterTwips: 60,
          fontSizeHalfPt: 24,
          lineTwips: 276,
          prefixColorHex: '0000FF',
          bodyColorHex: '0000FF',
          boldBody: true,
        }
      )
    );
    for (const q of part3) {
      const cleanStem = stripAnswerAndSolutionFromExamText(q.stemText);
      // Phần III không có phương án theo sau: chỉ gắn keepNext khi câu còn
      // bảng/ảnh đi kèm, TUYỆT ĐỐI không gắn hàng loạt — keepNext nối tiếp
      // nhau sẽ xích toàn bộ các câu thành một chuỗi không tách trang được.
      const hasFollowingBlocks = Boolean(
        (q.images && q.images.length > 0) ||
          (q.stemTables && q.stemTables.length > 0)
      );
      const stemInline = buildInlineRunsForOwner(
        cleanStem,
        q.stemInlineImages,
        q.images,
        q.displayIndex
      );
      blocks.push(
        buildStandardParagraphXml(`Câu ${q.displayIndex}. `, cleanStem, {
          keepNext: hasFollowingBlocks,
          keepLines: true,
          align: 'left',
          spaceBeforeTwips: 120,
          spaceAfterTwips: 0,
          fontSizeHalfPt: 24,
          lineTwips: 276,
          prefixColorHex: '0000FF',
          formulaLatex: q.formulaLatex,
          rawFormulaOmmlXml: q.rawFormulaOmmlXml,
          inlineImageRuns: stemInline.runs,
        })
      );
      appendQuestionTablesAndImages(q, false, stemInline.inlinedIds);

      if (highlightCorrectAnswers) {
        blocks.push(
          buildStandardParagraphXml(
            `Đáp án đúng: `,
            // LUẬT ĐÁP ÁN (20/11/2026): đáp số trống thì ghi rõ CHƯA XÁC ĐỊNH,
            // tuyệt đối không tự điền '0' như đáp án thật.
            (q.shortAnswer || '').trim() ||
              '— Chưa xác định (đề gốc không ghi đáp án) —',
            {
              prefixColorHex: 'FF0000',
              underlinePrefix: true,
              underlineBody: true,
              redBody: true,
              align: 'left',
              spaceBeforeTwips: 0,
              spaceAfterTwips: 30,
              fontSizeHalfPt: 24,
            }
          )
        );
      }
    }
  }

  if (part4.length > 0) {
    // Nếu đề gốc không có Phần II và III thì là PHẦN II. Nếu chỉ thiếu Phần III thì là PHẦN III. Nếu đủ thì là PHẦN IV.
    const essayRoman =
      part3.length === 0 && part2.length === 0
        ? 'PHẦN II'
        : part3.length === 0
        ? 'PHẦN III'
        : 'PHẦN IV';
    const essayRangeInstruction =
      part4.length === 1
        ? `Thí sinh trình bày lời giải chi tiết câu ${part4[0].displayIndex}.`
        : `Thí sinh trình bày lời giải chi tiết từ câu ${part4[0].displayIndex} đến câu ${part4[part4.length - 1].displayIndex}.`;

    blocks.push(
      buildStandardParagraphXml(
        `${essayRoman}. Tự luận. `,
        essayRangeInstruction,
        {
          keepNext: true,
          keepLines: true,
          align: 'left',
          spaceBeforeTwips: 140,
          spaceAfterTwips: 60,
          fontSizeHalfPt: 24,
          lineTwips: 276,
          prefixColorHex: '0000FF',
          bodyColorHex: '0000FF',
          boldBody: true,
        }
      )
    );

    for (const q of part4) {
      const cleanStem = stripAnswerAndSolutionFromExamText(q.stemText);
      const stemLines = cleanStem
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const firstLine = stemLines[0] || cleanStem;
      const essayAns = (q.essayAnswer || q.explanation || q.shortAnswer || '').trim();

      blocks.push(
        buildStandardParagraphXml(`Câu ${q.displayIndex}. `, firstLine, {
          keepNext: true,
          keepLines: true,
          align: 'left',
          spaceBeforeTwips: 120,
          spaceAfterTwips: 0,
          fontSizeHalfPt: 24,
          lineTwips: 276,
          prefixColorHex: '0000FF',
          formulaLatex: q.formulaLatex,
          rawFormulaOmmlXml: q.rawFormulaOmmlXml,
        })
      );

      for (let i = 1; i < stemLines.length; i++) {
        blocks.push(
          buildStandardParagraphXml('', stemLines[i], {
            keepNext: true,
            keepLines: true,
            align: 'left',
            spaceBeforeTwips: 0,
            spaceAfterTwips: 0,
            fontSizeHalfPt: 24,
            lineTwips: 240,
            formulaLatex: q.formulaLatex,
            rawFormulaOmmlXml: q.rawFormulaOmmlXml,
          })
        );
      }

      appendQuestionTablesAndImages(q);

      if (highlightCorrectAnswers && essayAns) {
        blocks.push(
          buildStandardParagraphXml(`Đáp án / Hướng dẫn chấm: `, essayAns, {
            prefixColorHex: 'FF0000',
            underlinePrefix: true,
            redBody: true,
            align: 'left',
            spaceBeforeTwips: 10,
            spaceAfterTwips: 30,
            fontSizeHalfPt: 24,
          })
        );
      }
    }
  }

  return blocks.join('\n');
}

/**
 * Tạo Footer Word (footer1.xml) có đánh Số Trang tự động (PAGE / NUMPAGES) và Số Mã Đề
 * Chuyển sang định dạng chữ thường đẹp & sư phạm (VD: “Môn: Sinh học — Lớp: 12 — Mã đề: 101”)
 * Tất cả dùng Times New Roman 12pt
 */
function buildFooterXml(
  config: ShuffleConfig,
  examCodeText: string,
  isLandscape: boolean = false
): string {
  const subjectLabel = formatPedagogicalSubject(config.subjectName);
  const cleanCode = examCodeText.replace(/^MÃ\s*ĐỀ[:\s]*/i, '').trim() || examCodeText;
  const gradeLabel = (config.gradeLevel || '12').replace(/^lớp\s+/i, '').trim() || '12';
  const rightTabPos = isLandscape ? '14570' : '9638';

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p>
    <w:pPr>
      <w:pBdr>
        <w:top w:val="single" w:sz="6" w:space="4" w:color="64748B"/>
      </w:pBdr>
      <w:tabs>
        <w:tab w:val="right" w:pos="${rightTabPos}"/>
      </w:tabs>
      <w:spacing w:before="40" w:after="0" w:line="240" w:lineRule="auto"/>
    </w:pPr>
    <w:r>
      <w:rPr>
        <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
        <w:i/>
        <w:color w:val="334155"/>
        <w:sz w:val="22"/><w:szCs w:val="22"/>
      </w:rPr>
      <w:t xml:space="preserve">${escapeXml(`Môn: ${subjectLabel} — Lớp: ${gradeLabel} — Mã đề: `)}</w:t>
    </w:r>
    <w:r>
      <w:rPr>
        <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
        <w:b/>
        <w:i/>
        <w:color w:val="0F172A"/>
        <w:sz w:val="22"/><w:szCs w:val="22"/>
      </w:rPr>
      <w:t xml:space="preserve">${escapeXml(cleanCode)}</w:t>
    </w:r>
    <w:r>
      <w:rPr>
        <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
        <w:sz w:val="22"/><w:szCs w:val="22"/>
      </w:rPr>
      <w:tab/>
    </w:r>
    <w:r>
      <w:rPr>
        <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
        <w:i/>
        <w:color w:val="334155"/>
        <w:sz w:val="22"/><w:szCs w:val="22"/>
      </w:rPr>
      <w:t xml:space="preserve">Trang </w:t>
    </w:r>
    <w:fldSimple w:instr="PAGE">
      <w:r>
        <w:rPr>
          <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
          <w:b/>
          <w:i/>
          <w:color w:val="0F172A"/>
          <w:sz w:val="22"/><w:szCs w:val="22"/>
        </w:rPr>
        <w:t>1</w:t>
      </w:r>
    </w:fldSimple>
    <w:r>
      <w:rPr>
        <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
        <w:i/>
        <w:color w:val="334155"/>
        <w:sz w:val="22"/><w:szCs w:val="22"/>
      </w:rPr>
      <w:t xml:space="preserve"> / </w:t>
    </w:r>
    <w:fldSimple w:instr="NUMPAGES">
      <w:r>
        <w:rPr>
          <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
          <w:b/>
          <w:i/>
          <w:color w:val="0F172A"/>
          <w:sz w:val="22"/><w:szCs w:val="22"/>
        </w:rPr>
        <w:t>1</w:t>
      </w:r>
    </w:fldSimple>
  </w:p>
</w:ftr>`;
}

/**
 * Đóng gói một tệp Word (.docx) hoàn chỉnh chuẩn OpenXML (hỗ trợ Footer đánh số trang + Mã đề & Nhúng ảnh QR + Ảnh/Sơ đồ bài tập)
 */
async function packOpenXmlDocx(
  documentBodyInnerXml: string,
  config: ShuffleConfig,
  footerExamCodeLabel: string,
  embeddedQrDataUrl?: string,
  embeddedImages?: Array<{ relId: string; dataUrl: string; fileName: string }>,
  isLandscape: boolean = false
): Promise<Blob> {
  const zip = new JSZip();
  const hasQrImage = Boolean(embeddedQrDataUrl);
  const hasAnyImage = hasQrImage || (embeddedImages && embeddedImages.length > 0);

  const utf8Encoder = new TextEncoder();
  const encodeUtf8Xml = (xmlStr: string): Uint8Array =>
    utf8Encoder.encode(xmlStr.normalize('NFC'));

  const defaultStylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
          xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="Times New Roman" w:cs="Times New Roman"/>
        <w:sz w:val="24"/>
        <w:szCs w:val="24"/>
        <w:lang w:val="vi-VN" w:eastAsia="vi-VN" w:bidi="ar-SA"/>
      </w:rPr>
    </w:rPrDefault>
  </w:docDefaults>
</w:styles>`;

  const settingsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
  <w:compat>
    <w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/>
  </w:compat>
  <m:mathPr>
    <m:mathFont m:val="Cambria Math"/>
    <m:brkBin m:val="before"/>
    <m:brkBinSub m:val="--"/>
    <m:smallFrac m:val="0"/>
    <m:dispDef/>
    <m:lMargin m:val="0"/>
    <m:rMargin m:val="0"/>
    <m:defJc m:val="centerGroup"/>
    <m:wrapIndent m:val="1440"/>
    <m:intLim m:val="subSup"/>
    <m:naryLim m:val="undOvr"/>
  </m:mathPr>
</w:settings>`;

  const fontTableXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:fonts xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:font w:name="Times New Roman">
    <w:charset w:val="00"/>
    <w:family w:val="roman"/>
    <w:pitch w:val="variable"/>
  </w:font>
  <w:font w:name="Cambria Math">
    <w:charset w:val="00"/>
    <w:family w:val="roman"/>
    <w:pitch w:val="variable"/>
  </w:font>
</w:fonts>`;

  zip.file(
    '[Content_Types].xml',
    encodeUtf8Xml(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  ${hasAnyImage ? '<Default Extension="png" ContentType="image/png"/>' : ''}
  ${hasAnyImage ? '<Default Extension="jpg" ContentType="image/jpeg"/>' : ''}
  ${hasAnyImage ? '<Default Extension="jpeg" ContentType="image/jpeg"/>' : ''}
  ${hasAnyImage ? '<Default Extension="gif" ContentType="image/gif"/>' : ''}
  ${hasAnyImage ? '<Default Extension="svg" ContentType="image/svg+xml"/>' : ''}
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>
  <Override PartName="/word/fontTable.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.fontTable+xml"/>
  <Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
</Types>`)
  );

  zip.file(
    '_rels/.rels',
    encodeUtf8Xml(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`)
  );

  const relsItems: string[] = [
    `<Relationship Id="rIdStyles1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`,
    `<Relationship Id="rIdSettings1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>`,
    `<Relationship Id="rIdFontTable1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/fontTable" Target="fontTable.xml"/>`,
    `<Relationship Id="rIdFooter1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>`,
  ];

  if (hasQrImage && embeddedQrDataUrl) {
    relsItems.push(
      `<Relationship Id="rIdQr1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/qrcode.png"/>`
    );
    zip.file('word/media/qrcode.png', dataUrlToUint8Array(embeddedQrDataUrl));
  }

  // Nhúng các ảnh minh họa, sơ đồ của đề thi
  if (embeddedImages && embeddedImages.length > 0) {
    for (const img of embeddedImages) {
      try {
        zip.file(`word/media/${img.fileName}`, dataUrlToUint8Array(img.dataUrl));
        relsItems.push(
          `<Relationship Id="${img.relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${img.fileName}"/>`
        );
      } catch (err) {
        console.warn('Không thể chuyển đổi dataUrl sang byte array cho ảnh:', img.fileName, err);
      }
    }
  }

  zip.file(
    'word/_rels/document.xml.rels',
    encodeUtf8Xml(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${relsItems.join('\n  ')}
</Relationships>`)
  );

  zip.file('word/styles.xml', encodeUtf8Xml(defaultStylesXml));
  zip.file('word/settings.xml', encodeUtf8Xml(settingsXml));
  zip.file('word/fontTable.xml', encodeUtf8Xml(fontTableXml));
  zip.file(
    'word/footer1.xml',
    encodeUtf8Xml(buildFooterXml(config, footerExamCodeLabel, isLandscape))
  );

  const pgSzXml = isLandscape
    ? `<w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/>`
    : `<w:pgSz w:w="11906" w:h="16838"/>`;

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
            xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
            xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
  <w:body>
    ${documentBodyInnerXml}
    <w:sectPr>
      <w:footerReference w:type="default" r:id="rIdFooter1"/>
      ${pgSzXml}
      <w:pgMar w:top="567" w:right="567" w:bottom="567" w:left="850" w:header="340" w:footer="340" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  zip.file('word/document.xml', encodeUtf8Xml(documentXml));

  return zip.generateAsync({
    type: 'blob',
    mimeType:
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
}

/**
 * Tiện ích 1: Xuất file Đề gốc giữ nguyên gạch chân đáp án đúng, tô đỏ và các phương án đúng ở các phần để giáo viên đối chiếu
 */
export async function exportCleanedMasterDocx(
  questions: ExamQuestion[],
  config: ShuffleConfig,
  includeSolutions: boolean = false
): Promise<Blob> {
  const { imagesToEmbed, imageRelMap } = await collectImagesAndBuildRelMap(questions);
  const shouldEmbedPhieuQM = !includeSolutions && config.embedPhieuQM2025 !== false;
  let phieuQmDrawingXml = '';

  if (shouldEmbedPhieuQM) {
    const { info, dataUrl } = await loadPhieuQMDataUrlBySubject(
      config.subjectName,
      config
    );
    const relId = 'rIdPhieuQM2025';
    imagesToEmbed.push({
      relId,
      dataUrl,
      fileName: info.standardFileName,
    });
    phieuQmDrawingXml = buildPhieuQM2025DrawingXml(relId, info);
  }

  const headerXml = buildExamNationalHeaderTableXml(
    config,
    'ĐỀ GỐC ĐỐI CHIẾU (GẠCH CHÂN & TÔ ĐỎ ĐÁP ÁN ĐÚNG)',
    Boolean(phieuQmDrawingXml)
  );
  // Đề gốc: luôn giữ nguyên gạch chân đáp án đúng, tô đỏ và các phương án đúng ở các phần để đối chiếu (highlightCorrectAnswers = true)
  const bodyQuestionsXml = buildQuestionsBodyXml(
    questions,
    config,
    true,
    includeSolutions,
    imageRelMap
  );
  const fullInnerXml = [headerXml, phieuQmDrawingXml, bodyQuestionsXml]
    .filter(Boolean)
    .join('\n');

  return packOpenXmlDocx(
    fullInnerXml,
    config,
    'Đề gốc đối chiếu',
    undefined,
    imagesToEmbed
  );
}

/**
 * Tiện ích 2: Xuất riêng Đề Gốc CÓ LỜI GIẢI CHI TIẾT (.docx)
 * Dành riêng cho giáo viên lưu trữ và ban chấm thi (Thỏa mãn yêu cầu 2)
 */
export async function exportMasterExamWithSolutionsDocx(
  questions: ExamQuestion[],
  config: ShuffleConfig
): Promise<Blob> {
  const { imagesToEmbed, imageRelMap } = await collectImagesAndBuildRelMap(questions);
  const headerXml = buildExamNationalHeaderTableXml(
    config,
    'ĐỀ GỐC CÓ LỜI GIẢI CHI TIẾT (CHUẨN 2025)',
    false
  );
  const bodyQuestionsXml = buildQuestionsBodyXml(
    questions,
    config,
    true,  // gạch chân / đỏ đáp án đúng
    true,  // in toàn bộ lời giải chi tiết
    imageRelMap
  );
  return packOpenXmlDocx(
    `${headerXml}\n${bodyQuestionsXml}`,
    config,
    'Đề gốc có lời giải',
    undefined,
    imagesToEmbed
  );
}

/**
 * Tiện ích 3: Xuất 1 tệp Đề thi hoán vị (.docx) DÀNH RIÊNG CHO HỌC SINH LÀM BÀI:
 * - [Trang 1]:
 *   1. Header thông tin kỳ thi (Tên trường, Môn, Thời gian, Mã đề thi: 101, 102...)
 *   2. CHÈN ẢNH PHIẾU QM 2025 NGAY BÊN DƯỚI HEADER (Width = 16.5cm, Height = 8.2cm, khóa cứng tỷ lệ)
 *   3. BẮT ĐẦU NỘI DUNG CÂU HỎI ĐỀ THI NGAY PHÍA DƯỚI MÉP ẢNH PHIẾU
 * - BẮT BUỘC KHÔNG CÓ LỜI GIẢI & KHÔNG CÓ ĐÁP ÁN Ở CUỐI ĐỀ
 * - Tự động nhúng hình ảnh, sơ đồ sinh động
 * - Footer sư phạm chữ thường: “Môn: Sinh học — Lớp: 12 — Mã đề: 101”
 */
export async function exportSingleVariantDocx(
  variant: ShuffledVariant,
  config: ShuffleConfig
): Promise<Blob> {
  const { imagesToEmbed, imageRelMap } = await collectImagesAndBuildRelMap(variant.questions);

  // Tự động nạp ảnh phiếu trả lời trắc nghiệm (theo môn học mặc định hoặc theo mẫu phiếu giáo viên tùy chọn)
  let phieuQmDrawingXml = '';
  if (config.embedPhieuQM2025 !== false) {
    const { info, dataUrl } = await loadPhieuQMDataUrlBySubject(
      config.subjectName,
      config
    );
    const relId = 'rIdPhieuQM2025';
    imagesToEmbed.push({
      relId,
      dataUrl,
      fileName: info.standardFileName,
    });
    phieuQmDrawingXml = buildPhieuQM2025DrawingXml(relId, info);
  }

  const headerXml = buildExamNationalHeaderTableXml(
    config,
    `MÃ ĐỀ THI: ${variant.examCode}`,
    Boolean(phieuQmDrawingXml)
  );

  // Học sinh làm bài: highlightCorrectAnswers = false, includeSolutions = false
  const questionsXml = buildQuestionsBodyXml(
    variant.questions,
    config,
    false,
    false,
    imageRelMap
  );

  const footerEndXml = [
    buildStandardParagraphXml(
      '-------------------- HẾT --------------------',
      '',
      {
        align: 'center',
        spaceBeforeTwips: 160,
        spaceAfterTwips: 80,
        fontSizeHalfPt: 24,
        keepNext: true,
        keepLines: true,
      }
    ),
    buildStandardParagraphXml(
      '(Thí sinh không được sử dụng tài liệu. Cán bộ coi thi không giải thích gì thêm)',
      '',
      { align: 'center', italicBody: true, spaceAfterTwips: 160, fontSizeHalfPt: 24 }
    ),
  ].join('\n');

  // Thứ tự chuẩn Trang 1: 1. Header -> 2. Ảnh Phiếu QM 2025 (16.5cm x 8.2cm) -> 3. Nội dung câu hỏi đề thi
  const fullInnerXml = [headerXml, phieuQmDrawingXml, questionsXml, footerEndXml]
    .filter(Boolean)
    .join('\n');

  return packOpenXmlDocx(
    fullInnerXml,
    config,
    variant.examCode,
    undefined,
    imagesToEmbed
  );
}

/**
 * Xây dựng bảng ma trận đối chiếu đáp án đa mã đề chuẩn Khảo thí:
 * - Cực kỳ tiết kiệm diện tích (vừa vặn trên 1 trang A4)
 * - Xếp song song các mã đề (101, 102, 103, 104...) theo từng câu
 * - Phân nhóm màu sắc và kẻ viền chuyên nghiệp, giáo viên nhìn là đối chiếu được ngay lập tức, không bị rối mắt
 */
function buildCrossReferencingAnswerMatrixXml(variants: ShuffledVariant[]): string {
  if (!variants || variants.length === 0) return '';

  const numCols = variants.length + 1; // Cột 'Câu' + các cột Mã đề
  const col1Pct = 900;
  const otherColPct = Math.floor((5000 - col1Pct) / Math.max(1, variants.length));

  // --- HEADER ROW ---
  const headerCells = [
    `<w:tc>
      <w:tcPr>
        <w:tcW w:w="${col1Pct}" w:type="pct"/>
        <w:shd w:val="clear" w:color="auto" w:fill="1E3A8A"/>
        <w:vAlign w:val="center"/>
      </w:tcPr>
      <w:p>
        <w:pPr><w:jc w:val="center"/><w:spacing w:before="60" w:after="60"/></w:pPr>
        <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="FFFFFF"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>CÂU</w:t></w:r>
      </w:p>
    </w:tc>`,
    ...variants.map((v) => `<w:tc>
      <w:tcPr>
        <w:tcW w:w="${otherColPct}" w:type="pct"/>
        <w:shd w:val="clear" w:color="auto" w:fill="0284C7"/>
        <w:vAlign w:val="center"/>
      </w:tcPr>
      <w:p>
        <w:pPr><w:jc w:val="center"/><w:spacing w:before="60" w:after="60"/></w:pPr>
        <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="FFFFFF"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>MÃ ${escapeXml(v.examCode)}</w:t></w:r>
      </w:p>
    </w:tc>`),
  ].join('\n');

  const headerRowXml = `<w:tr><w:trPr><w:tblHeader/></w:trPr>${headerCells}</w:tr>`;

  // --- PHẦN I ---
  const maxP1 = Math.max(0, ...variants.map((v) => v.answerKey.part1.length));
  const p1RowsXml: string[] = [];
  if (maxP1 > 0) {
    p1RowsXml.push(`<w:tr>
      <w:tc>
        <w:tcPr>
          <w:tcW w:w="5000" w:type="pct"/>
          <w:gridSpan w:val="${numCols}"/>
          <w:shd w:val="clear" w:color="auto" w:fill="E0F2FE"/>
        </w:tcPr>
        <w:p>
          <w:pPr><w:jc w:val="left"/><w:spacing w:before="60" w:after="60"/></w:pPr>
          <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="0369A1"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>PHẦN I. CÂU TRẮC NGHIỆM NHIỀU PHƯƠNG ÁN LỰA CHỌN (0.25 điểm / câu)</w:t></w:r>
        </w:p>
      </w:tc>
    </w:tr>`);

    for (let q = 1; q <= maxP1; q++) {
      const isEven = q % 2 === 0;
      const rowFill = isEven ? 'F8FAFC' : 'FFFFFF';
      const cells = [
        `<w:tc>
          <w:tcPr>
            <w:tcW w:w="${col1Pct}" w:type="pct"/>
            <w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/>
            <w:vAlign w:val="center"/>
          </w:tcPr>
          <w:p>
            <w:pPr><w:jc w:val="center"/><w:spacing w:before="30" w:after="30"/></w:pPr>
            <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="0F172A"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>${q}</w:t></w:r>
          </w:p>
        </w:tc>`,
        ...variants.map((v) => {
          const item = v.answerKey.part1.find((x) => x.questionNumber === q);
          const ans = item ? item.answer : '—';
          return `<w:tc>
            <w:tcPr>
              <w:tcW w:w="${otherColPct}" w:type="pct"/>
              <w:shd w:val="clear" w:color="auto" w:fill="${rowFill}"/>
              <w:vAlign w:val="center"/>
            </w:tcPr>
            <w:p>
              <w:pPr><w:jc w:val="center"/><w:spacing w:before="30" w:after="30"/></w:pPr>
              <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="DC2626"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr><w:t>${escapeXml(String(ans))}</w:t></w:r>
            </w:p>
          </w:tc>`;
        }),
      ].join('\n');
      p1RowsXml.push(`<w:tr><w:trPr><w:cantSplit/></w:trPr>${cells}</w:tr>`);
    }
  }

  // --- PHẦN II ---
  const maxP2 = Math.max(0, ...variants.map((v) => v.answerKey.part2.length));
  const p2RowsXml: string[] = [];
  if (maxP2 > 0) {
    p2RowsXml.push(`<w:tr>
      <w:tc>
        <w:tcPr>
          <w:tcW w:w="5000" w:type="pct"/>
          <w:gridSpan w:val="${numCols}"/>
          <w:shd w:val="clear" w:color="auto" w:fill="ECFDF5"/>
        </w:tcPr>
        <w:p>
          <w:pPr><w:jc w:val="left"/><w:spacing w:before="60" w:after="60"/></w:pPr>
          <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="065F46"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>PHẦN II. CÂU TRẮC NGHIỆM ĐÚNG SAI (Đúng 1 ý: 0.1đ; 2 ý: 0.25đ; 3 ý: 0.5đ; 4 ý: 1.0đ)</w:t></w:r>
        </w:p>
      </w:tc>
    </w:tr>`);

    for (let q = 1; q <= maxP2; q++) {
      const isEven = q % 2 === 0;
      const rowFill = isEven ? 'F0FDF4' : 'FFFFFF';
      const cells = [
        `<w:tc>
          <w:tcPr>
            <w:tcW w:w="${col1Pct}" w:type="pct"/>
            <w:shd w:val="clear" w:color="auto" w:fill="D1FAE5"/>
            <w:vAlign w:val="center"/>
          </w:tcPr>
          <w:p>
            <w:pPr><w:jc w:val="center"/><w:spacing w:before="40" w:after="40"/></w:pPr>
            <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="065F46"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>Câu ${q}</w:t></w:r>
          </w:p>
        </w:tc>`,
        ...variants.map((v) => {
          const item = v.answerKey.part2.find((x) => x.questionNumber === q);
          const seq = item ? `${item.dsString} (${item.tfString})` : '—';
          return `<w:tc>
            <w:tcPr>
              <w:tcW w:w="${otherColPct}" w:type="pct"/>
              <w:shd w:val="clear" w:color="auto" w:fill="${rowFill}"/>
              <w:vAlign w:val="center"/>
            </w:tcPr>
            <w:p>
              <w:pPr><w:jc w:val="center"/><w:spacing w:before="40" w:after="40"/></w:pPr>
              <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="047857"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>${escapeXml(String(seq))}</w:t></w:r>
            </w:p>
          </w:tc>`;
        }),
      ].join('\n');
      p2RowsXml.push(`<w:tr><w:trPr><w:cantSplit/></w:trPr>${cells}</w:tr>`);
    }
  }

  // --- PHẦN III ---
  const maxP3 = Math.max(0, ...variants.map((v) => v.answerKey.part3.length));
  const p3RowsXml: string[] = [];
  if (maxP3 > 0) {
    p3RowsXml.push(`<w:tr>
      <w:tc>
        <w:tcPr>
          <w:tcW w:w="5000" w:type="pct"/>
          <w:gridSpan w:val="${numCols}"/>
          <w:shd w:val="clear" w:color="auto" w:fill="FFFBEB"/>
        </w:tcPr>
        <w:p>
          <w:pPr><w:jc w:val="left"/><w:spacing w:before="60" w:after="60"/></w:pPr>
          <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="78350F"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>PHẦN III. CÂU TRẮC NGHIỆM TRẢ LỜI NGẮN (0.25 điểm / câu)</w:t></w:r>
        </w:p>
      </w:tc>
    </w:tr>`);

    for (let q = 1; q <= maxP3; q++) {
      const isEven = q % 2 === 0;
      const rowFill = isEven ? 'FEFCE8' : 'FFFFFF';
      const cells = [
        `<w:tc>
          <w:tcPr>
            <w:tcW w:w="${col1Pct}" w:type="pct"/>
            <w:shd w:val="clear" w:color="auto" w:fill="FEF3C7"/>
            <w:vAlign w:val="center"/>
          </w:tcPr>
          <w:p>
            <w:pPr><w:jc w:val="center"/><w:spacing w:before="40" w:after="40"/></w:pPr>
            <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="92400E"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>Câu ${q}</w:t></w:r>
          </w:p>
        </w:tc>`,
        ...variants.map((v) => {
          const item = v.answerKey.part3.find((x) => x.questionNumber === q);
          const ans = item ? item.answer : '—';
          return `<w:tc>
            <w:tcPr>
              <w:tcW w:w="${otherColPct}" w:type="pct"/>
              <w:shd w:val="clear" w:color="auto" w:fill="${rowFill}"/>
              <w:vAlign w:val="center"/>
            </w:tcPr>
            <w:p>
              <w:pPr><w:jc w:val="center"/><w:spacing w:before="40" w:after="40"/></w:pPr>
              <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="B45309"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>${escapeXml(String(ans))}</w:t></w:r>
            </w:p>
          </w:tc>`;
        }),
      ].join('\n');
      p3RowsXml.push(`<w:tr><w:trPr><w:cantSplit/></w:trPr>${cells}</w:tr>`);
    }
  }

  // --- PHẦN TỰ LUẬN (PHẦN III NẾU KHÔNG CÓ TRẢ LỜI NGẮN, HOẶC PHẦN IV NẾU CÓ TRẢ LỜI NGẮN) ---
  const p4Items = variants[0]?.answerKey?.part4 || [];
  const essayRoman = maxP3 === 0 ? 'PHẦN III' : 'PHẦN IV';
  const p4TablesXml =
    p4Items.length > 0
      ? buildEssayGradingAndRubricTablesXml(p4Items, essayRoman)
      : '';

  const hasObjectiveRows = maxP1 > 0 || maxP2 > 0 || maxP3 > 0;
  const matrixTblXml = hasObjectiveRows
    ? `<w:tbl>
    <w:tblPr>
      <w:tblW w:w="5000" w:type="pct"/>
      <w:tblBorders>
        <w:top w:val="single" w:sz="10" w:space="0" w:color="1E3A8A"/>
        <w:left w:val="single" w:sz="10" w:space="0" w:color="1E3A8A"/>
        <w:bottom w:val="single" w:sz="10" w:space="0" w:color="1E3A8A"/>
        <w:right w:val="single" w:sz="10" w:space="0" w:color="1E3A8A"/>
        <w:insideH w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
        <w:insideV w:val="single" w:sz="6" w:space="0" w:color="94A3B8"/>
      </w:tblBorders>
      <w:tblCellMar>
        <w:top w:w="30" w:type="dxa"/>
        <w:left w:w="50" w:type="dxa"/>
        <w:bottom w:w="30" w:type="dxa"/>
        <w:right w:w="50" w:type="dxa"/>
      </w:tblCellMar>
    </w:tblPr>
    ${headerRowXml}
    ${p1RowsXml.join('\n')}
    ${p2RowsXml.join('\n')}
    ${p3RowsXml.join('\n')}
  </w:tbl>`
    : '';

  return [matrixTblXml, p4TablesXml].filter(Boolean).join('\n');
}

/**
 * Tiện ích 4: Xuất File BẢNG ĐÁP ÁN MA TRẬN ĐA MÃ ĐỀ NỘP KHẢO THÍ CHUẨN TRÊN 1 TRANG A4:
 * - Dạng Ma trận đối chiếu (Matrix Grid) song song các mã đề, cực kỳ gọn và không bị rối mắt
 * - Tích hợp Mã QR Tổng Hợp Đa Mã Đề (Master Multi-Exam QR Code) để GV quét 1 lần nạp đủ toàn bộ key
 * - Có sẵn khung chữ ký khảo thí & cán bộ coi thi, in nộp ngay không cần chỉnh sửa!
 */
export async function exportMasterAnswerSheetDocx(
  variants: ShuffledVariant[],
  config: ShuffleConfig
): Promise<Blob> {
  const headerXml = buildExamNationalHeaderTableXml(
    config,
    `BẢNG ĐÁP ÁN CHÍNH THỨC NỘP KHẢO THÍ (${variants.length} MÃ ĐỀ: ${variants.map((v) => v.examCode).join(', ')})`
  );

  const subHeadingXml = `<w:p>
    <w:pPr>
      <w:spacing w:before="80" w:after="60"/>
      <w:jc w:val="center"/>
    </w:pPr>
    <w:r>
      <w:rPr>
        <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
        <w:b/>
        <w:color w:val="1E3A8A"/>
        <w:sz w:val="26"/><w:szCs w:val="26"/>
      </w:rPr>
      <w:t>BẢNG MA TRẬN ĐỐI CHIẾU ĐÁP ÁN CHẤM THI CÁC MÃ ĐỀ</w:t>
    </w:r>
  </w:p>`;

  // 1. Tạo bảng ma trận đối chiếu đa mã đề (Cross-Referencing Matrix)
  const matrixTableXml = buildCrossReferencingAnswerMatrixXml(variants);

  // 2. Tạo Bộ 4 Mã QR Tổng Hợp Tất Cả Mã Đề (1. QM 2025 — 2. TNMaker — 3. Azota — 4. UnT)
  const { tripleQr } = await generateMasterMultiQrCode(variants, config);
  const qrImagesToEmbed: Array<{ relId: string; dataUrl: string; fileName: string }> = [];

  if (tripleQr.qm2025.qrDataUrl) {
    qrImagesToEmbed.push({
      relId: 'rIdQrQm2025',
      dataUrl: tripleQr.qm2025.qrDataUrl,
      fileName: 'qr_master_qm2025.png',
    });
  }
  if (tripleQr.tnmaker.qrDataUrl) {
    qrImagesToEmbed.push({
      relId: 'rIdQrTnMaker',
      dataUrl: tripleQr.tnmaker.qrDataUrl,
      fileName: 'qr_master_tnmaker.png',
    });
  }
  if (tripleQr.azota.qrDataUrl) {
    qrImagesToEmbed.push({
      relId: 'rIdQrAzota',
      dataUrl: tripleQr.azota.qrDataUrl,
      fileName: 'qr_master_azota.png',
    });
  }
  if (tripleQr.unt?.qrDataUrl) {
    qrImagesToEmbed.push({
      relId: 'rIdQrUnt',
      dataUrl: tripleQr.unt.qrDataUrl,
      fileName: 'qr_master_unt.png',
    });
  }

  // 3. Khung bảng nhúng đồng thời 4 Mã QR Chấm Thi (QM 2025, TNMaker, Azota, UnT)
  const qrSectionXml =
    qrImagesToEmbed.length >= 3
      ? `<w:p>
          <w:pPr>
            <w:spacing w:before="100" w:after="40"/>
            <w:jc w:val="center"/>
          </w:pPr>
          <w:r>
            <w:rPr>
              <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/>
              <w:b/>
              <w:color w:val="0F172A"/>
              <w:sz w:val="22"/><w:szCs w:val="22"/>
            </w:rPr>
            <w:t>BỘ 4 MÃ QR CHẤM THI TỔNG HỢP (${variants.length} MÃ ĐỀ — QUÉT 1 LẦN NẠP ĐỦ KEY)</w:t>
          </w:r>
        </w:p>
        <w:tbl>
          <w:tblPr>
            <w:tblW w:w="5000" w:type="pct"/>
            <w:tblBorders>
              <w:top w:val="single" w:sz="6" w:space="0" w:color="CBD5E1"/>
              <w:left w:val="single" w:sz="6" w:space="0" w:color="CBD5E1"/>
              <w:bottom w:val="single" w:sz="6" w:space="0" w:color="CBD5E1"/>
              <w:right w:val="single" w:sz="6" w:space="0" w:color="CBD5E1"/>
              <w:insideH w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/>
              <w:insideV w:val="single" w:sz="6" w:space="0" w:color="CBD5E1"/>
            </w:tblBorders>
          </w:tblPr>
          <w:tr>
            <w:tc>
              <w:tcPr><w:tcW w:w="1250" w:type="pct"/><w:vAlign w:val="center"/></w:tcPr>
              <w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="30" w:after="15"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="92400E"/><w:sz w:val="18"/></w:rPr><w:t>1. QM 2025</w:t></w:r></w:p>
              ${buildEmbeddedQrDrawingXml('rIdQrQm2025', 'QM2025_MASTER')}
            </w:tc>
            <w:tc>
              <w:tcPr><w:tcW w:w="1250" w:type="pct"/><w:vAlign w:val="center"/></w:tcPr>
              <w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="30" w:after="15"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="1E40AF"/><w:sz w:val="18"/></w:rPr><w:t>2. TNMAKER</w:t></w:r></w:p>
              ${buildEmbeddedQrDrawingXml('rIdQrTnMaker', 'TNMAKER_MASTER')}
            </w:tc>
            <w:tc>
              <w:tcPr><w:tcW w:w="1250" w:type="pct"/><w:vAlign w:val="center"/></w:tcPr>
              <w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="30" w:after="15"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="065F46"/><w:sz w:val="18"/></w:rPr><w:t>3. AZOTA</w:t></w:r></w:p>
              ${buildEmbeddedQrDrawingXml('rIdQrAzota', 'AZOTA_MASTER')}
            </w:tc>
            <w:tc>
              <w:tcPr><w:tcW w:w="1250" w:type="pct"/><w:vAlign w:val="center"/></w:tcPr>
              <w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="30" w:after="15"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="7E22CE"/><w:sz w:val="18"/></w:rPr><w:t>4. UNT DẠY HỌC</w:t></w:r></w:p>
              ${buildEmbeddedQrDrawingXml('rIdQrUnt', 'UNT_MASTER')}
            </w:tc>
          </w:tr>
        </w:tbl>
        <w:p>
          <w:pPr>
            <w:spacing w:before="40" w:after="80"/>
            <w:jc w:val="center"/>
          </w:pPr>
          <w:r>
            <w:rPr>
              <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/>
              <w:i/>
              <w:color w:val="475569"/>
              <w:sz w:val="20"/><w:szCs w:val="20"/>
            </w:rPr>
            <w:t>(Giáo viên mở phần mềm QM 2025, TNMaker, Azota hoặc UnT Dạy Học tương ứng trên điện thoại và quét đúng mã QR của phần mềm đó)</w:t>
          </w:r>
        </w:p>`
      : '';

  // 4. Phần cuối đáp án ghi: Người ra đề ( Ký và ghi rõ họ và tên) + Họ tên Giáo viên ra đề
  const teacherFullName = (config.teacherName || '').trim();
  const teacherNameParagraphXml = teacherFullName
    ? `<w:p>
          <w:pPr><w:jc w:val="center"/><w:spacing w:before="560" w:after="20"/></w:pPr>
          <w:r>
            <w:rPr>
              <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
              <w:b/>
              <w:sz w:val="24"/><w:szCs w:val="24"/>
            </w:rPr>
            <w:t>${escapeXml(teacherFullName)}</w:t>
          </w:r>
        </w:p>`
    : `<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="560" w:after="20"/></w:pPr></w:p>`;

  const signatureTableXml = `<w:tbl>
    <w:tblPr>
      <w:tblW w:w="5000" w:type="pct"/>
      <w:tblBorders>
        <w:top w:val="none" w:sz="0" w:space="0" w:color="auto"/>
        <w:left w:val="none" w:sz="0" w:space="0" w:color="auto"/>
        <w:bottom w:val="none" w:sz="0" w:space="0" w:color="auto"/>
        <w:right w:val="none" w:sz="0" w:space="0" w:color="auto"/>
        <w:insideH w:val="none" w:sz="0" w:space="0" w:color="auto"/>
        <w:insideV w:val="none" w:sz="0" w:space="0" w:color="auto"/>
      </w:tblBorders>
      <w:tblCellMar>
        <w:top w:w="140" w:type="dxa"/>
        <w:left w:w="60" w:type="dxa"/>
        <w:bottom w:w="80" w:type="dxa"/>
        <w:right w:w="60" w:type="dxa"/>
      </w:tblCellMar>
    </w:tblPr>
    <w:tr>
      <w:tc>
        <w:tcPr><w:tcW w:w="2500" w:type="pct"/></w:tcPr>
        <w:p><w:pPr><w:jc w:val="center"/></w:pPr></w:p>
      </w:tc>
      <w:tc>
        <w:tcPr><w:tcW w:w="2500" w:type="pct"/></w:tcPr>
        <w:p>
          <w:pPr><w:jc w:val="center"/><w:spacing w:before="40" w:after="20"/></w:pPr>
          <w:r>
            <w:rPr>
              <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
              <w:b/>
              <w:sz w:val="24"/><w:szCs w:val="24"/>
            </w:rPr>
            <w:t>Người ra đề</w:t>
          </w:r>
        </w:p>
        <w:p>
          <w:pPr><w:jc w:val="center"/><w:spacing w:before="0" w:after="40"/></w:pPr>
          <w:r>
            <w:rPr>
              <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
              <w:i/>
              <w:color w:val="475569"/>
              <w:sz w:val="22"/><w:szCs w:val="22"/>
            </w:rPr>
            <w:t>( Ký và ghi rõ họ và tên)</w:t>
          </w:r>
        </w:p>
        ${teacherNameParagraphXml}
      </w:tc>
    </w:tr>
  </w:tbl>`;

  const fullInnerXml = `${headerXml}\n${subHeadingXml}\n${matrixTableXml}\n${qrSectionXml}\n${signatureTableXml}`;

  return packOpenXmlDocx(
    fullInnerXml,
    config,
    `Bảng đáp án ma trận (${variants.length} mã đề)`,
    undefined,
    qrImagesToEmbed
  );
}

/**
 * Tiện ích 5: Xuất tệp Word (.docx) KHUNG MA TRẬN & BẢN ĐẶC TẢ ĐỀ KIỂM TRA ĐỊNH KỲ THEO CÔNG VĂN 7991/BGDĐT-GDTrH:
 * - Phụ lục 1: Khung ma trận kiểm tra định kỳ phân theo 3 phần thi & 3 cấp độ nhận thức (NB: 40%, TH: 30%, VD: 30%)
 * - Phụ lục 2: Bản đặc tả chuẩn GDPT 2018 với Yêu cầu cần đạt chi tiết
 * - Khung chữ ký Hiệu trưởng duyệt / Tổ trưởng chuyên môn / Giáo viên ra đề
 */
export async function exportMatrixAndSpecificationDocx(
  questions: ExamQuestion[],
  config: ShuffleConfig
): Promise<Blob> {
  const { matrixRows, specRows, summary } = buildCV7991MatrixAndSpecification(questions);

  const headerXml = buildExamNationalHeaderTableXml(
    config,
    'MA TRẬN VÀ BẢN ĐẶC TẢ ĐỀ KIỂM TRA ĐỊNH KỲ (CV 7991/BGDĐT-GDTrH)'
  );

  const docTitleXml = `<w:p>
    <w:pPr><w:jc w:val="center"/><w:spacing w:before="120" w:after="40"/></w:pPr>
    <w:r>
      <w:rPr>
        <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
        <w:b/>
        <w:color w:val="1E3A8A"/>
        <w:sz w:val="26"/><w:szCs w:val="26"/>
      </w:rPr>
      <w:t>KHUNG MA TRẬN VÀ BẢN ĐẶC TẢ ĐỀ KIỂM TRA ĐỊNH KỲ</w:t>
    </w:r>
  </w:p>
  <w:p>
    <w:pPr><w:jc w:val="center"/><w:spacing w:before="0" w:after="100"/></w:pPr>
    <w:r>
      <w:rPr>
        <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
        <w:i/>
        <w:color w:val="334155"/>
        <w:sz w:val="22"/><w:szCs w:val="22"/>
      </w:rPr>
      <w:t>${escapeXml(`Môn: ${config.subjectName} — ${config.gradeLevel || 'Lớp 12'} — Thời gian làm bài: ${config.durationMinutes} phút`)}</w:t>
    </w:r>
    <w:r><w:br/></w:r>
    <w:r>
      <w:rPr>
        <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
        <w:i/>
        <w:color w:val="64748B"/>
        <w:sz w:val="20"/><w:szCs w:val="20"/>
      </w:rPr>
      <w:t>${escapeXml('(Xây dựng theo chuẩn Công văn số 7991/BGDĐT-GDTrH ngày 20/12/2024 của Bộ GD&ĐT)')}</w:t>
    </w:r>
  </w:p>`;

  // 1. PHỤ LỤC 1: KHUNG MA TRẬN ĐỀ KIỂM TRA
  const sec1Heading = `<w:p>
    <w:pPr><w:jc w:val="left"/><w:spacing w:before="120" w:after="60"/></w:pPr>
    <w:r>
      <w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/><w:b/><w:color w:val="0369A1"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr>
      <w:t>I. KHUNG MA TRẬN ĐỀ KIỂM TRA ĐỊNH KỲ (PHỤ LỤC 1 — CV 7991)</w:t>
    </w:r>
  </w:p>`;

  const tnrFontXml = `<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>`;
  const hasPart4 = summary.totalP4 > 0;

  // Độ rộng cột chuẩn theo tỉ lệ 5000 pct (100% khổ ngang A4 Landscape = 14570 dxa)
  // Khi không có Phần IV: [220, 880, 1200, 620, 620, 620, 280, 280, 280] = 5000
  // Khi có Phần IV:       [200, 780, 1080, 530, 530, 530, 530, 280, 270, 270] = 5000
  const mColWidths = hasPart4
    ? [200, 780, 1080, 530, 530, 530, 530, 280, 270, 270]
    : [220, 880, 1200, 620, 620, 620, 280, 280, 280];

  const buildTwoLineHeaderCell = (wPct: number, line1: string, line2: string, fillHex: string = '0284C7') => `<w:tc>
    <w:tcPr><w:tcW w:w="${wPct}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${fillHex}"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p>
      <w:pPr><w:jc w:val="center"/><w:spacing w:before="20" w:after="20"/></w:pPr>
      <w:r><w:rPr>${tnrFontXml}<w:b/><w:color w:val="FFFFFF"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>${escapeXml(line1)}</w:t></w:r>
      <w:r><w:br/></w:r>
      <w:r><w:rPr>${tnrFontXml}<w:b/><w:color w:val="E0F2FE"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t>${escapeXml(line2)}</w:t></w:r>
    </w:p>
  </w:tc>`;

  const buildHeaderCell = (wPct: number, text: string, fillHex: string = '0284C7') => `<w:tc>
    <w:tcPr><w:tcW w:w="${wPct}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${fillHex}"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p>
      <w:pPr><w:jc w:val="center"/><w:spacing w:before="20" w:after="20"/></w:pPr>
      <w:r><w:rPr>${tnrFontXml}<w:b/><w:color w:val="FFFFFF"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>${escapeXml(text)}</w:t></w:r>
    </w:p>
  </w:tc>`;

  const matrixHeaderRow = `<w:tr>
    <w:trPr><w:tblHeader/></w:trPr>
    ${buildHeaderCell(mColWidths[0], 'TT')}
    ${buildHeaderCell(mColWidths[1], 'Chủ đề / Chương')}
    ${buildHeaderCell(mColWidths[2], 'Đơn vị kiến thức / Kĩ năng')}
    ${buildTwoLineHeaderCell(mColWidths[3], 'Phần I (Nhiều LC)', 'NB - TH - VD')}
    ${buildTwoLineHeaderCell(mColWidths[4], 'Phần II (Đúng/Sai)', 'NB - TH - VD (Ý)')}
    ${buildTwoLineHeaderCell(mColWidths[5], 'Phần III (TL Ngắn)', 'NB - TH - VD')}
    ${hasPart4 ? buildTwoLineHeaderCell(mColWidths[6], 'Phần IV (Tự luận)', 'NB - TH - VD') : ''}
    ${buildHeaderCell(mColWidths[hasPart4 ? 7 : 6], 'Tổng số')}
    ${buildHeaderCell(mColWidths[hasPart4 ? 8 : 7], 'Điểm số')}
    ${buildHeaderCell(mColWidths[hasPart4 ? 9 : 8], 'Tỉ lệ %')}
  </w:tr>`;

  const matrixBodyRows = matrixRows
    .map((r, idx) => {
      const fill = idx % 2 === 0 ? 'F8FAFC' : 'FFFFFF';
      return `<w:tr>
        <w:tc><w:tcPr><w:tcW w:w="${mColWidths[0]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:b/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>${r.tt}</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="${mColWidths[1]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/></w:pPr>${buildRichScientificRunsAndMathXml(
          r.topic,
          { bold: true, fontSizeHalfPt: 20 }
        )}</w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="${mColWidths[2]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/></w:pPr>${buildRichScientificRunsAndMathXml(
          r.unit,
          { fontSizeHalfPt: 20 }
        )}</w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="${mColWidths[3]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>${r.p1NhanBiet} - ${r.p1ThongHieu} - ${r.p1VanDung}</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="${mColWidths[4]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>${r.p2NhanBiet} - ${r.p2ThongHieu} - ${r.p2VanDung}</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="${mColWidths[5]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>${r.p3NhanBiet} - ${r.p3ThongHieu} - ${r.p3VanDung}</w:t></w:r></w:p></w:tc>
        ${
          hasPart4
            ? `<w:tc><w:tcPr><w:tcW w:w="${mColWidths[6]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>${r.p4NhanBiet} - ${r.p4ThongHieu} - ${r.p4VanDung}</w:t></w:r></w:p></w:tc>`
            : ''
        }
        <w:tc><w:tcPr><w:tcW w:w="${mColWidths[hasPart4 ? 7 : 6]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:b/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>${r.totalQuestionsOrCommands}</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="${mColWidths[hasPart4 ? 8 : 7]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:b/><w:color w:val="DC2626"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>${r.totalScore} đ</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="${mColWidths[hasPart4 ? 9 : 8]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:b/><w:color w:val="0369A1"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>${r.ratioPct}%</w:t></w:r></w:p></w:tc>
      </w:tr>`;
    })
    .join('\n');

  const span3Width = mColWidths[0] + mColWidths[1] + mColWidths[2];
  const matrixTotalRow = `<w:tr>
    <w:tc><w:tcPr><w:tcW w:w="${span3Width}" w:type="pct"/><w:gridSpan w:val="3"/><w:shd w:val="clear" w:color="auto" w:fill="E2E8F0"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:b/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>TỔNG CỘNG TOÀN ĐỀ (NB: ${summary.nhanBietPct}% — TH: ${summary.thongHieuPct}% — VD: ${summary.vanDungPct}%)</w:t></w:r></w:p></w:tc>
    <w:tc><w:tcPr><w:tcW w:w="${mColWidths[3]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="E2E8F0"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:b/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>${summary.totalP1} câu (${summary.p1TotalScore}đ)</w:t></w:r></w:p></w:tc>
    <w:tc><w:tcPr><w:tcW w:w="${mColWidths[4]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="E2E8F0"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:b/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>${summary.totalP2Questions} câu (${summary.totalP2Commands} ý - ${summary.p2TotalScore}đ)</w:t></w:r></w:p></w:tc>
    <w:tc><w:tcPr><w:tcW w:w="${mColWidths[5]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="E2E8F0"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:b/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>${summary.totalP3} câu (${summary.p3TotalScore}đ)</w:t></w:r></w:p></w:tc>
    ${
      hasPart4
        ? `<w:tc><w:tcPr><w:tcW w:w="${mColWidths[6]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="E2E8F0"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:b/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>${summary.totalP4} câu (${summary.p4TotalScore}đ)</w:t></w:r></w:p></w:tc>`
        : ''
    }
    <w:tc><w:tcPr><w:tcW w:w="${mColWidths[hasPart4 ? 7 : 6]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="E2E8F0"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:b/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>${questions.length}</w:t></w:r></w:p></w:tc>
    <w:tc><w:tcPr><w:tcW w:w="${mColWidths[hasPart4 ? 8 : 7]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="E2E8F0"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:b/><w:color w:val="DC2626"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>${summary.totalScore} đ</w:t></w:r></w:p></w:tc>
    <w:tc><w:tcPr><w:tcW w:w="${mColWidths[hasPart4 ? 9 : 8]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="E2E8F0"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:b/><w:color w:val="0369A1"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>100%</w:t></w:r></w:p></w:tc>
  </w:tr>`;

  const matrixGridColsXml = mColWidths
    .map((wPct) => `<w:gridCol w:w="${Math.round((wPct / 5000) * 14570)}"/>`)
    .join('');

  const matrixTableXml = `<w:tbl>
    <w:tblPr>
      <w:tblW w:w="5000" w:type="pct"/>
      <w:tblBorders>
        <w:top w:val="single" w:sz="6" w:space="0" w:color="475569"/>
        <w:left w:val="single" w:sz="6" w:space="0" w:color="475569"/>
        <w:bottom w:val="single" w:sz="6" w:space="0" w:color="475569"/>
        <w:right w:val="single" w:sz="6" w:space="0" w:color="475569"/>
        <w:insideH w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
        <w:insideV w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
      </w:tblBorders>
      <w:tblCellMar><w:top w:w="50" w:type="dxa"/><w:left w:w="70" w:type="dxa"/><w:bottom w:w="50" w:type="dxa"/><w:right w:w="70" w:type="dxa"/></w:tblCellMar>
    </w:tblPr>
    <w:tblGrid>${matrixGridColsXml}</w:tblGrid>
    ${matrixHeaderRow}
    ${matrixBodyRows}
    ${matrixTotalRow}
  </w:tbl>`;

  // 2. PHỤ LỤC 2: BẢN ĐẶC TẢ ĐỀ KIỂM TRA ĐỊNH KỲ
  const sec2Heading = `<w:p>
    <w:pPr><w:jc w:val="left"/><w:spacing w:before="160" w:after="60"/></w:pPr>
    <w:r>
      <w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/><w:b/><w:color w:val="0369A1"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr>
      <w:t>II. BẢN ĐẶC TẢ ĐỀ KIỂM TRA ĐỊNH KỲ (PHỤ LỤC 2 — CV 7991)</w:t>
    </w:r>
  </w:p>`;

  const sColWidths = hasPart4
    ? [200, 750, 950, 480, 1660, 240, 240, 240, 240]
    : [220, 820, 1020, 500, 1690, 250, 250, 250];

  const specHeaderRow = `<w:tr>
    <w:trPr><w:tblHeader/></w:trPr>
    ${buildHeaderCell(sColWidths[0], 'TT', '065F46')}
    ${buildHeaderCell(sColWidths[1], 'Chủ đề / Chương', '065F46')}
    ${buildHeaderCell(sColWidths[2], 'Đơn vị kiến thức / Kĩ năng', '065F46')}
    ${buildHeaderCell(sColWidths[3], 'Mức độ', '065F46')}
    ${buildHeaderCell(sColWidths[4], 'Yêu cầu cần đạt (Chuẩn GDPT 2018)', '065F46')}
    ${buildHeaderCell(sColWidths[5], 'Phần I', '065F46')}
    ${buildHeaderCell(sColWidths[6], 'Phần II (Ý)', '065F46')}
    ${buildHeaderCell(sColWidths[7], 'Phần III', '065F46')}
    ${hasPart4 ? buildHeaderCell(sColWidths[8], 'Phần IV', '065F46') : ''}
  </w:tr>`;

  const specBodyRows = specRows
    .map((s, idx) => {
      const fill = idx % 2 === 0 ? 'F0FDF4' : 'FFFFFF';
      const levelColor =
        s.cognitiveLevel === 'Nhận biết'
          ? '0284C7'
          : s.cognitiveLevel === 'Thông hiểu'
          ? '059669'
          : 'D97706';
      return `<w:tr>
        <w:tc><w:tcPr><w:tcW w:w="${sColWidths[0]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:b/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>${s.tt}</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="${sColWidths[1]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/></w:pPr>${buildRichScientificRunsAndMathXml(
          s.topic,
          { bold: true, fontSizeHalfPt: 20 }
        )}</w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="${sColWidths[2]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/></w:pPr>${buildRichScientificRunsAndMathXml(
          s.unit,
          { fontSizeHalfPt: 20 }
        )}</w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="${sColWidths[3]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:b/><w:color w:val="${levelColor}"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>${escapeXml(s.cognitiveLevel)}</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="${sColWidths[4]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="both"/></w:pPr>${buildRichScientificRunsAndMathXml(
          s.learningOutcomes.join(' '),
          { fontSizeHalfPt: 20 }
        )}</w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="${sColWidths[5]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:b/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>${s.p1Count || '—'}</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="${sColWidths[6]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:b/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>${s.p2CommandCount || '—'}</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="${sColWidths[7]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:b/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>${s.p3Count || '—'}</w:t></w:r></w:p></w:tc>
        ${
          hasPart4
            ? `<w:tc><w:tcPr><w:tcW w:w="${sColWidths[8]}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:b/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>${s.p4Count || '—'}</w:t></w:r></w:p></w:tc>`
            : ''
        }
      </w:tr>`;
    })
    .join('\n');

  const specGridColsXml = sColWidths
    .map((wPct) => `<w:gridCol w:w="${Math.round((wPct / 5000) * 14570)}"/>`)
    .join('');

  const specTableXml = `<w:tbl>
    <w:tblPr>
      <w:tblW w:w="5000" w:type="pct"/>
      <w:tblBorders>
        <w:top w:val="single" w:sz="6" w:space="0" w:color="475569"/>
        <w:left w:val="single" w:sz="6" w:space="0" w:color="475569"/>
        <w:bottom w:val="single" w:sz="6" w:space="0" w:color="475569"/>
        <w:right w:val="single" w:sz="6" w:space="0" w:color="475569"/>
        <w:insideH w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
        <w:insideV w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
      </w:tblBorders>
      <w:tblCellMar><w:top w:w="50" w:type="dxa"/><w:left w:w="70" w:type="dxa"/><w:bottom w:w="50" w:type="dxa"/><w:right w:w="70" w:type="dxa"/></w:tblCellMar>
    </w:tblPr>
    <w:tblGrid>${specGridColsXml}</w:tblGrid>
    ${specHeaderRow}
    ${specBodyRows}
  </w:tbl>`;

  // 3. Khung chữ ký phê duyệt 3 bên: BGH duyệt / Tổ trưởng chuyên môn / Giáo viên ra đề
  const teacherSignLineXml = (config.teacherName || '').trim()
    ? `<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="560" w:after="20"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:b/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>${escapeXml((config.teacherName || '').trim())}</w:t></w:r></w:p>`
    : '';
  const signXml = `<w:tbl>
    <w:tblPr>
      <w:tblW w:w="5000" w:type="pct"/>
      <w:tblBorders>
        <w:top w:val="none" w:sz="0" w:space="0" w:color="auto"/>
        <w:left w:val="none" w:sz="0" w:space="0" w:color="auto"/>
        <w:bottom w:val="none" w:sz="0" w:space="0" w:color="auto"/>
        <w:right w:val="none" w:sz="0" w:space="0" w:color="auto"/>
        <w:insideH w:val="none" w:sz="0" w:space="0" w:color="auto"/>
        <w:insideV w:val="none" w:sz="0" w:space="0" w:color="auto"/>
      </w:tblBorders>
      <w:tblCellMar><w:top w:w="120" w:type="dxa"/><w:bottom w:w="80" w:type="dxa"/></w:tblCellMar>
    </w:tblPr>
    <w:tr>
      <w:tc>
        <w:tcPr><w:tcW w:w="1700" w:type="pct"/></w:tcPr>
        <w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:b/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>HIỆU TRƯỞNG / BGH DUYỆT</w:t></w:r></w:p>
        <w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:i/><w:color w:val="64748B"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>(Ký, đóng dấu)</w:t></w:r></w:p>
      </w:tc>
      <w:tc>
        <w:tcPr><w:tcW w:w="1650" w:type="pct"/></w:tcPr>
        <w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:b/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>TỔ TRƯỞNG CHUYÊN MÔN</w:t></w:r></w:p>
        <w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:i/><w:color w:val="64748B"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>(Ký và ghi rõ họ tên)</w:t></w:r></w:p>
      </w:tc>
      <w:tc>
        <w:tcPr><w:tcW w:w="1650" w:type="pct"/></w:tcPr>
        <w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:b/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>GIÁO VIÊN RA ĐỀ</w:t></w:r></w:p>
        <w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${tnrFontXml}<w:i/><w:color w:val="64748B"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t>(Ký và ghi rõ họ tên)</w:t></w:r></w:p>
        ${teacherSignLineXml}
      </w:tc>
    </w:tr>
  </w:tbl>`;

  const fullInnerXml = `${headerXml}\n${docTitleXml}\n${sec1Heading}\n${matrixTableXml}\n${sec2Heading}\n${specTableXml}\n${signXml}`;

  return packOpenXmlDocx(
    fullInnerXml,
    config,
    'Ma trận và Bản đặc tả CV 7991',
    undefined,
    undefined,
    true
  );
}

/**
 * Định dạng ngày tháng chuẩn dd-mm-yy theo yêu cầu đặt tên tệp xuất ra đồng nhất (dd/mm/yy)
 */
export function getFormattedDateDdMmYy(date: Date = new Date()): string {
  const dd = String(date.getDate()).padStart(2, '0');
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const yy = String(date.getFullYear()).slice(-2);
  return `${dd}-${mm}-${yy}`;
}

export function getFormattedDateMmDdYy(date: Date = new Date()): string {
  return getFormattedDateDdMmYy(date);
}

function cleanFileSegment(raw: string): string {
  return (raw || '')
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '')
    .replace(/\s+/g, ' ');
}

/**
 * Rút gọn tên Kỳ kiểm tra để đặt tên file tổng ngắn gọn: "Môn [...]-KT [...]-dd-mm-yy"
 * (Tự động bỏ chữ "Kỳ kiểm tra" hoặc "Kiểm tra" bị lặp ở đầu vì đã có tiền tố "KT ")
 */
function formatShortExamTitleForFileName(rawTitle: string): string {
  const cleaned = cleanFileSegment(rawTitle || 'Ôn tập');
  const stripped = cleaned.replace(/^(?:kỳ\s+kiểm\s+tra|kiểm\s+tra|kì\s+kiểm\s+tra|kt)\s+/i, '').trim();
  return stripped || cleaned || 'Ôn tập';
}

/**
 * Tạo chuỗi tên tệp tổng tải về theo đúng nguyên tắc ngắn gọn, dễ nhìn nhất:
 * "Môn [....]-KT [....]-dd-mm-yy" (dùng dấu - thay cho / để an toàn 100% trên Windows/Mac/Linux)
 * Ví dụ: Môn Sinh học 12-KT Cuối học kì 1-05-11-26.zip
 */
export function buildMasterBundleBaseName(config: ShuffleConfig): string {
  const subjectPart = cleanFileSegment(config.subjectName || 'KHTN');
  const examPart = formatShortExamTitleForFileName(config.examTitle || 'Ôn tập');
  const datePart = getFormattedDateDdMmYy();
  return `Môn ${subjectPart}-KT ${examPart}-${datePart}`;
}

export function buildStandardExportFileName(
  config: ShuffleConfig,
  extension: 'docx' | 'zip' | 'csv' | 'png' | 'txt' | 'xlsx',
  suffix?: string
): string {
  const baseName = buildMasterBundleBaseName(config);
  if (!suffix) {
    return `${baseName}.${extension}`;
  }
  const cleanSuffix = cleanFileSegment(suffix);
  return `${cleanSuffix} (${baseName}).${extension}`;
}

export async function exportAllVariantsZipBundle(
  variants: ShuffledVariant[],
  masterQuestions: ExamQuestion[],
  config: ShuffleConfig
): Promise<Blob> {
  const bundleZip = new JSZip();
  const utf8Encoder = new TextEncoder();

  // Đặt thư mục tổng bên trong trùng khớp tên gói tải về: Môn [....]-KT [....]-dd-mm-yy
  // Bên trong có đúng 2 thư mục rõ ràng, đơn giản, dễ nhìn nhất cho giáo viên:
  // 1. Thư mục đề:
  //    - Đề gốc.docx, Đề gốc có lời giải.docx
  //    - Đề 101.docx, Đề 102.docx...
  // 2. Thư mục đáp án:
  //    - Đáp án.docx, Ma trận đặc tả CV 7991.docx
  //    - Mã QR QM 2025.png, Mã QR TNMaker.png, Mã QR Azota.png, Mã QR UnT Dạy Học.png
  //    - Excel QM 2025.xlsx, Excel TNMaker.xlsx, Excel Azota.xlsx, Excel UnT Dạy Học.xlsx
  //    - Đáp án tổng hợp.csv
  const thuMucDe = bundleZip.folder('Thư mục đề');
  const thuMucDapAn = bundleZip.folder('Thư mục đáp án');

  // 1. Lưu vào "Thư mục đề": Đề gốc, Đề gốc có lời giải, và các đề trộn: Đề [Mã đề]
  const [masterCleanBlob, masterSolutionsBlob] = await Promise.all([
    exportCleanedMasterDocx(masterQuestions, config, false),
    exportMasterExamWithSolutionsDocx(masterQuestions, config),
  ]);

  thuMucDe?.file('Đề gốc.docx', masterCleanBlob);
  thuMucDe?.file('Đề gốc có lời giải.docx', masterSolutionsBlob);

  for (const v of variants) {
    const docxBlob = await exportSingleVariantDocx(v, config);
    thuMucDe?.file(`Đề ${cleanFileSegment(v.examCode)}.docx`, docxBlob);
  }

  // 2. Lưu vào "Thư mục đáp án": Đáp án, Mã QR [...], Excel [...]
  const [masterAnswerDocxBlob, matrixSpecDocxBlob] = await Promise.all([
    exportMasterAnswerSheetDocx(variants, config),
    exportMatrixAndSpecificationDocx(masterQuestions, config),
  ]);

  thuMucDapAn?.file('Đáp án.docx', masterAnswerDocxBlob);
  thuMucDapAn?.file('Ma trận đặc tả CV 7991.docx', matrixSpecDocxBlob);

  try {
    const qrPayloadLines: string[] = [];
    const totalBatches = Math.ceil(variants.length / MAX_CODES_PER_SINGLE_QR);
    for (let bIdx = 0; bIdx < totalBatches; bIdx++) {
      const batch = variants.slice(
        bIdx * MAX_CODES_PER_SINGLE_QR,
        (bIdx + 1) * MAX_CODES_PER_SINGLE_QR
      );
      const codeRangeLabel =
        batch.length === 1
          ? `${batch[0].examCode}`
          : `${batch[0].examCode}-${batch[batch.length - 1].examCode}`;
      const batchSuffix = totalBatches === 1 ? '' : ` (Cụm ${bIdx + 1}: Đề ${codeRangeLabel})`;

      const batchTripleQr = await generateTripleGradingQrSet(batch);
      if (batchTripleQr.qm2025.qrDataUrl) {
        thuMucDapAn?.file(
          `Mã QR QM 2025${batchSuffix}.png`,
          dataUrlToUint8Array(batchTripleQr.qm2025.qrDataUrl)
        );
        qrPayloadLines.push(
          `=== 1. MÃ QR QM 2025 (Đề ${codeRangeLabel}) ===\n${batchTripleQr.qm2025.qrPayload}\n`
        );
      }
      if (batchTripleQr.tnmaker.qrDataUrl) {
        thuMucDapAn?.file(
          `Mã QR TNMaker${batchSuffix}.png`,
          dataUrlToUint8Array(batchTripleQr.tnmaker.qrDataUrl)
        );
        qrPayloadLines.push(
          `=== 2. MÃ QR TNMAKER (Đề ${codeRangeLabel}) ===\n${batchTripleQr.tnmaker.qrPayload}\n`
        );
      }
      if (batchTripleQr.azota.qrDataUrl) {
        thuMucDapAn?.file(
          `Mã QR Azota${batchSuffix}.png`,
          dataUrlToUint8Array(batchTripleQr.azota.qrDataUrl)
        );
        qrPayloadLines.push(
          `=== 3. MÃ QR AZOTA (Đề ${codeRangeLabel}) ===\n${batchTripleQr.azota.qrPayload}\n`
        );
      }
      if (batchTripleQr.unt.qrDataUrl) {
        thuMucDapAn?.file(
          `Mã QR UnT Dạy Học${batchSuffix}.png`,
          dataUrlToUint8Array(batchTripleQr.unt.qrDataUrl)
        );
        qrPayloadLines.push(
          `=== 4. MÃ QR UNT DẠY HỌC (Đề ${codeRangeLabel}) ===\n${batchTripleQr.unt.qrPayload}\n`
        );
      }
    }

    if (qrPayloadLines.length > 0) {
      thuMucDapAn?.file(
        'Mã QR Payload.txt',
        utf8Encoder.encode(qrPayloadLines.join('\n').normalize('NFC'))
      );
    }

    const [xlsxQm, xlsxTn, xlsxAz, xlsxUnt] = await Promise.all([
      exportGradingExcelXlsx(variants, 'QM2025'),
      exportGradingExcelXlsx(variants, 'TNMAKER'),
      exportGradingExcelXlsx(variants, 'AZOTA'),
      exportGradingExcelXlsx(variants, 'UNT'),
    ]);
    thuMucDapAn?.file('Excel QM 2025.xlsx', xlsxQm);
    thuMucDapAn?.file('Excel TNMaker.xlsx', xlsxTn);
    thuMucDapAn?.file('Excel Azota.xlsx', xlsxAz);
    thuMucDapAn?.file('Excel UnT Dạy Học.xlsx', xlsxUnt);
  } catch (err) {
    console.warn('Không thể lưu bộ 4 ảnh QR chung & Excel vào zip:', err);
  }

  const csvLines: string[] = [
    'Ma_De,Phan_I_ABCD,Phan_II_DungSai,Phan_III_TraLoiNgan,Nguoi_Ra_De,QR_Payload_Chung_QM2025,QR_Payload_Chung_TNMaker,QR_Payload_Chung_Azota,QR_Payload_Chung_UnTDayHoc',
  ];
  const teacherStr = (config.teacherName || '').trim().replace(/"/g, '""');
  for (const v of variants) {
    const p1 = v.answerKey.part1.map((x) => `${x.questionNumber}${x.answer}`).join(' ');
    const p2 = v.answerKey.part2.map((x) => `${x.questionNumber}:${x.dsString}(${x.tfString})`).join(' ');
    const p3 = v.answerKey.part3.map((x) => `${x.questionNumber}=${x.answer}`).join(' ');
    const qmStr = (v.tripleQr?.qm2025.qrPayload || v.qrPayload).replace(/"/g, '""');
    const tnStr = (v.tripleQr?.tnmaker.qrPayload || '').replace(/"/g, '""');
    const azStr = (v.tripleQr?.azota.qrPayload || '').replace(/"/g, '""');
    const untStr = (v.tripleQr?.unt.qrPayload || '').replace(/"/g, '""');
    csvLines.push(
      `"${v.examCode}","${p1}","${p2}","${p3}","${teacherStr}","${qmStr}","${tnStr}","${azStr}","${untStr}"`
    );
  }
  thuMucDapAn?.file(
    'Đáp án tổng hợp.csv',
    utf8Encoder.encode(('\uFEFF' + csvLines.join('\n')).normalize('NFC'))
  );

  return bundleZip.generateAsync({ type: 'blob' });
}

/**
 * Tiện ích 5: Tải riêng bộ ảnh 4 Mã QR Chung tích hợp các mã đề (QM 2025, TNMaker, Azota, UnT Dạy Học) + 4 File Excel chuẩn (.zip)
 */
export async function exportQrCodesZip(
  variants: ShuffledVariant[],
  config: ShuffleConfig
): Promise<Blob> {
  const qrZip = new JSZip();
  const lines: string[] = [];

  const totalBatches = Math.ceil(variants.length / MAX_CODES_PER_SINGLE_QR);
  for (let bIdx = 0; bIdx < totalBatches; bIdx++) {
    const batch = variants.slice(
      bIdx * MAX_CODES_PER_SINGLE_QR,
      (bIdx + 1) * MAX_CODES_PER_SINGLE_QR
    );
    const codeRangeLabel =
      batch.length === 1
        ? `${batch[0].examCode}`
        : `${batch[0].examCode}-${batch[batch.length - 1].examCode}`;
    const batchSuffix = totalBatches === 1 ? '' : ` (Cụm ${bIdx + 1}: Đề ${codeRangeLabel})`;

    const batchTripleQr = await generateTripleGradingQrSet(batch);
    if (batchTripleQr.qm2025.qrDataUrl) {
      qrZip.file(
        `Mã QR QM 2025${batchSuffix}.png`,
        dataUrlToUint8Array(batchTripleQr.qm2025.qrDataUrl)
      );
      lines.push(`=== 1. MÃ QR QM 2025 (Đề ${codeRangeLabel}) ===\n${batchTripleQr.qm2025.qrPayload}\n`);
    }
    if (batchTripleQr.tnmaker.qrDataUrl) {
      qrZip.file(
        `Mã QR TNMaker${batchSuffix}.png`,
        dataUrlToUint8Array(batchTripleQr.tnmaker.qrDataUrl)
      );
      lines.push(`=== 2. MÃ QR TNMAKER (Đề ${codeRangeLabel}) ===\n${batchTripleQr.tnmaker.qrPayload}\n`);
    }
    if (batchTripleQr.azota.qrDataUrl) {
      qrZip.file(
        `Mã QR Azota${batchSuffix}.png`,
        dataUrlToUint8Array(batchTripleQr.azota.qrDataUrl)
      );
      lines.push(`=== 3. MÃ QR AZOTA (Đề ${codeRangeLabel}) ===\n${batchTripleQr.azota.qrPayload}\n`);
    }
    if (batchTripleQr.unt.qrDataUrl) {
      qrZip.file(
        `Mã QR UnT Dạy Học${batchSuffix}.png`,
        dataUrlToUint8Array(batchTripleQr.unt.qrDataUrl)
      );
      lines.push(`=== 4. MÃ QR UNT DẠY HỌC (Đề ${codeRangeLabel}) ===\n${batchTripleQr.unt.qrPayload}\n`);
    }
  }

  const [xlsxQm, xlsxTn, xlsxAz, xlsxUnt] = await Promise.all([
    exportGradingExcelXlsx(variants, 'QM2025'),
    exportGradingExcelXlsx(variants, 'TNMAKER'),
    exportGradingExcelXlsx(variants, 'AZOTA'),
    exportGradingExcelXlsx(variants, 'UNT'),
  ]);
  qrZip.file('Excel QM 2025.xlsx', xlsxQm);
  qrZip.file('Excel TNMaker.xlsx', xlsxTn);
  qrZip.file('Excel Azota.xlsx', xlsxAz);
  qrZip.file('Excel UnT Dạy Học.xlsx', xlsxUnt);

  qrZip.file('Mã QR Payload.txt', lines.join('\n'));
  return qrZip.generateAsync({ type: 'blob' });
}

/**
 * Tiện ích 6: Đóng gói trọn bộ 4 Đề AI Tương Đương thành 1 file .ZIP
 */
export async function exportFourAiClonesZipBundle(
  aiVariants: Array<{ examCode: string; title: string; questions: ExamQuestion[] }>,
  config: ShuffleConfig
): Promise<Blob> {
  const aiZip = new JSZip();
  const folderStudent = aiZip.folder('Thư mục đề AI tương đương');

  for (const v of aiVariants) {
    const studentBlob = await exportCleanedMasterDocx(
      v.questions,
      {
        ...config,
        examSubtitle: `${v.title.toUpperCase()} — MÃ ĐỀ: ${v.examCode}`,
      },
      false
    );
    folderStudent?.file(`Đề ${cleanFileSegment(v.examCode)}.docx`, studentBlob);
  }

  return aiZip.generateAsync({ type: 'blob' });
}

/**
 * Helper kích hoạt tải file trên trình duyệt
 */
export function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

/**
 * Xuất toàn bộ Vai trò, 12 Tính năng (mỗi tính năng 1 khung viền màu đồng bộ riêng biệt) và Hướng dẫn sử dụng hệ thống ra tệp Word (.docx) chuẩn đẹp
 */
export async function exportUserManualDocx(features: any[] = []): Promise<Blob> {
  const zip = new JSZip();

  const titlePara = `<w:p>
    <w:pPr><w:jc w:val="center"/><w:spacing w:before="120" w:after="60"/></w:pPr>
    <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="1E3A8A"/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr><w:t>CẨM NANG 12 TÍNH NĂNG &amp; HƯỚNG DẪN SỬ DỤNG TOÀN DIỆN</w:t></w:r>
  </w:p>
  <w:p>
    <w:pPr><w:jc w:val="center"/><w:spacing w:before="0" w:after="120"/></w:pPr>
    <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="0284C7"/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr><w:t>HỆ THỐNG XỬ LÝ, BIÊN TẬP VÀ TRỘN ĐỀ THI EDUMIX 2025</w:t></w:r>
  </w:p>
  <w:p>
    <w:pPr><w:jc w:val="center"/><w:spacing w:before="0" w:after="200"/></w:pPr>
    <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:i/><w:color w:val="334155"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>Tác giả: Thầy Hồ Tấn Khải — Giáo viên Trường THPT Mang Thít, Sở GD&amp;ĐT Vĩnh Long (ĐT/Zalo: 0939580982)</w:t></w:r>
  </w:p>`;

  const h1 = (title: string, color: string = '1E3A8A') => `<w:p>
    <w:pPr><w:jc w:val="left"/><w:spacing w:before="220" w:after="100"/></w:pPr>
    <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="${color}"/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr><w:t>${escapeXml(title)}</w:t></w:r>
  </w:p>`;

  const p = (text: string, isBold: boolean = false) => `<w:p>
    <w:pPr><w:jc w:val="both"/><w:spacing w:line="276" w:lineRule="auto" w:before="40" w:after="60"/></w:pPr>
    <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/>${isBold ? '<w:b/>' : ''}<w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr><w:t>${escapeXml(text)}</w:t></w:r>
  </w:p>`;

  const bullet = (title: string, desc: string, color: string = '0F172A') => `<w:p>
    <w:pPr><w:jc w:val="both"/><w:spacing w:before="30" w:after="40"/><w:ind w:left="320" w:hanging="200"/></w:pPr>
    <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="${color}"/><w:sz w:val="23"/><w:szCs w:val="23"/></w:rPr><w:t>• ${escapeXml(title)}: </w:t></w:r>
    <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:sz w:val="23"/><w:szCs w:val="23"/></w:rPr><w:t>${escapeXml(desc)}</w:t></w:r>
  </w:p>`;

  /**
   * Tạo khung có viền màu đồng bộ trong Word cho từng tính năng
   */
  const buildColoredFeatureFrameXml = (
    code: string,
    title: string,
    borderColor: string,
    bgTint: string,
    bullets: Array<[string, string]>,
    specText: string
  ) => {
    const bulletXml = bullets.map(([bTitle, bDesc]) => bullet(bTitle, bDesc, borderColor)).join('\n');
    return `<w:tbl>
      <w:tblPr>
        <w:tblW w:w="5000" w:type="pct"/>
        <w:tblBorders>
          <w:top w:val="single" w:sz="12" w:space="0" w:color="${borderColor}"/>
          <w:left w:val="single" w:sz="12" w:space="0" w:color="${borderColor}"/>
          <w:bottom w:val="single" w:sz="12" w:space="0" w:color="${borderColor}"/>
          <w:right w:val="single" w:sz="12" w:space="0" w:color="${borderColor}"/>
          <w:insideH w:val="single" w:sz="6" w:space="0" w:color="${borderColor}"/>
        </w:tblBorders>
        <w:tblCellMar><w:top w:w="100" w:type="dxa"/><w:left w:w="160" w:type="dxa"/><w:bottom w:w="100" w:type="dxa"/><w:right w:w="160" w:type="dxa"/></w:tblCellMar>
      </w:tblPr>
      <w:tr>
        <w:tc>
          <w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="${borderColor}"/></w:tcPr>
          <w:p>
            <w:pPr><w:jc w:val="left"/><w:spacing w:before="20" w:after="20"/></w:pPr>
            <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:color w:val="FFFFFF"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t>${escapeXml(code)} — ${escapeXml(title)}</w:t></w:r>
          </w:p>
        </w:tc>
      </w:tr>
      <w:tr>
        <w:tc>
          <w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="${bgTint}"/></w:tcPr>
          ${bulletXml}
          <w:p>
            <w:pPr><w:jc w:val="both"/><w:spacing w:before="60" w:after="20"/></w:pPr>
            <w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:i/><w:color w:val="${borderColor}"/><w:sz w:val="21"/><w:szCs w:val="21"/></w:rPr><w:t>[Thông số kỹ thuật]: ${escapeXml(specText)}</w:t></w:r>
          </w:p>
        </w:tc>
      </w:tr>
    </w:tbl>
    <w:p><w:pPr><w:spacing w:before="60" w:after="60"/></w:pPr></w:p>`;
  };

  const twelveFeatureFrames = [
    buildColoredFeatureFrameXml(
      'TÍNH NĂNG 01 (KHUNG XANH LAM)',
      'Bộ 3 Mã QR Chấm Thi Chuẩn Gốc 100% (1. QM 2025 · 2. TNMaker · 3. Azota)',
      '1D4ED8',
      'EFF6FF',
      [
        ['3 Mã QR Độc Lập Chuẩn Gốc', 'Sinh đồng thời 3 mã QR đúng chuẩn JSON/chuỗi gốc của từng phần mềm chấm thi QM 2025, TNMaker và Azota.'],
        ['QR Tổng Hợp Đa Mã Đề & QR Từng Mã Đề', 'Quét 1 lần nạp đủ tất cả các mã đề (101, 102, 103, 104...) hoặc quét riêng từng mã đề.'],
        ['Nhúng Word Tự Động', 'Tự động nhúng cả 3 khung mã QR vào trang cuối file Word Bảng Đáp Án.'],
      ],
      'JSON Payload gốc QM 2025, TNMaker, Azota · Độ tương phản 100% Đen/Trắng chuẩn Camera AI.'
    ),
    buildColoredFeatureFrameXml(
      'TÍNH NĂNG 02 (KHUNG XANH NGỌC LỤC BẢO)',
      'Ô Tùy Chọn Phiếu Trả Lời Trắc Nghiệm Nổi Bật & Xuất 3 File Excel (.xlsx) Chuẩn',
      '047857',
      'ECFDF5',
      [
        ['Khung Chọn 5 Mẫu Phiếu QM 2025 & Tải Phiếu Riêng', 'Mặc định tích hợp sẵn 5 mẫu phiếu chuẩn (QM 2025 40-8-6, QM 40-16-12, QM 30-20-00, QM A4-40-Ngang 40-0-0, QM Ôn tập TL Ngắn 0-0-10) và hỗ trợ giáo viên tải lên phiếu riêng (.pdf, .jpg, .png). Mọi phiếu được chọn đều tự động nhúng vào tất cả các mã đề trộn.'],
        ['3 File Excel .xlsx Chuyên Biệt', 'Tương thích 100% với tính năng Nhập đáp án từ Excel trên QM 2025, TNMaker và Azota cho cả 3 phần thi.'],
      ],
      '5 Mẫu phiếu QM 2025 + Tải phiếu tùy chỉnh (.PDF/.JPG/.PNG) nhúng vào mọi đề trộn · 3 File Excel .xlsx.'
    ),
    buildColoredFeatureFrameXml(
      'TÍNH NĂNG 03 (KHUNG TÍM THẠCH ANH)',
      'Bộ Tự Động Chữa Lỗi Đề Gốc (Auto-Healing Pipeline) & Bóc Tách Đa Tầng 4 Phần',
      '6D28D9',
      'F5F3FF',
      [
        ['Auto-Healing Bảng Biểu Vỡ Khung & Đè Chữ', 'Tự động gỡ bỏ chế độ bảng bao quanh chữ (w:tblpPr / Around) về khối độc lập (In-line/Block); tự động tái cân bằng độ rộng cột bảng phương án A, B, C, D về 25% × 4 cột hoặc 50% × 2 cột.'],
        ['Đa Kênh Nhận Diện Đáp Án & Hỗ Trợ Phần IV Tự Luận', 'Nhận diện tự động Gạch chân (<w:u>), Tô chữ màu đỏ/xanh (<w:color>), Tô nền Highlight và Bảng đáp án cuối đề. Giữ nguyên thứ tự câu hỏi Phần IV Tự luận và tự động tích hợp vào Bảng đáp án.'],
      ],
      'Gỡ bảng nổi w:tblpPr · Tái cân bằng cột 25%/50% · Quét đồng thời Phần I, II, III và Phần IV (Tự luận).'
    ),
    buildColoredFeatureFrameXml(
      'TÍNH NĂNG 04 (KHUNG VÀNG HỔ PHÁCH)',
      'Hàn Gắn & Chuẩn Hóa Công Thức Toán - Lý - Hóa - Sinh, Vectơ, Số Mũ & Ký Hiệu Đặc Biệt',
      'B45309',
      'FFFBEB',
      [
        ['Hàn Gắn Công Thức Toán & Vật Lý (OMML + MathType OLE)', 'Tự động nối các thẻ <m:oMath> hoặc <w:r> bị cắt đôi (Equation Stitcher); dịch chuẩn OMML và MathType OLE (fallback ảnh vector/bitmap nếu object lỗi). Bảo toàn dấu vectơ (v⃗, a⃗, F⃗, AB⃗), số mũ và ký hiệu Ω, μ, λ, π, Δ, α, β, ω, ⊥, ∥, °C.'],
        ['Tự Nâng/Hạ Chỉ Số Hóa Học & Chuẩn Hóa Di Truyền Sinh Học', 'Tự phát hiện công thức Hóa học gõ thường (H2SO4, Ca(OH)2, Cu2+, SO42-) chuyển về chỉ số chuẩn (H₂SO₄, Ca(OH)₂, Cu²⁺, SO₄²⁻, mũi tên →, ⇌, ↓, ↑); đóng gói kiểu gen phân số (AB/ab) về phân số chuẩn, giữ nguyên XᴬXᵃ, ♂, ♀.'],
      ],
      'Equation Stitcher + KaTeX & MathJax 3 + Auto Sub/Superscript Hóa-Sinh + CSS Responsive.'
    ),
    buildColoredFeatureFrameXml(
      'TÍNH NĂNG 05 (KHUNG ĐỎ HỒNG NGỌC)',
      'Động Cơ Nhận Diện & Bóc Tách Hình Ảnh Đa Tầng Từ Đề Gốc (Không Lỗi, Không Rơi Ảnh)',
      'BE123C',
      'FFF1F2',
      [
        ['Nhận Diện 100% Ảnh Từ Đề Gốc (.docx, .pdf & Clipboard)', 'Bóc tách trọn vẹn ảnh nằm trên dòng riêng (Standalone Image), ảnh đặt dưới 4 phương án A/B/C/D, ảnh kèm chú thích ("Hình 1", "Hình bên", "Sơ đồ", "Đồ thị"), ảnh trong bảng chia 2 cột không viền và ảnh trong <mc:AlternateContent> / Drawing Canvas.'],
        ['Thu Hồi Chủ Quyền Không Gian & Giải Mã WMF/EMF 300 DPI', 'Khóa ảnh trôi nổi (wp:anchor) vào đúng câu hỏi sở hữu, chống nhảy nhầm sang câu kế tiếp; giải mã trực tiếp ảnh .wmf/.emf sang PNG, khử nền xám, khóa tỉ lệ gốc (Aspect Ratio) và gắn nhãn [HINH_ANH_CAU_X] sao chép sang mọi mã đề.'],
      ],
      'Spatial Ownership Heuristic + WMF/EMF DIB & Vector Decoder + Deep Clone [HINH_ANH_CAU_X].'
    ),
    buildColoredFeatureFrameXml(
      'TÍNH NĂNG 06 (KHUNG XANH CỔ VỊT)',
      'Lưu Chỉnh Sửa Từng Câu Độc Lập, Nút Lưu Toàn Bộ & Tự Động Sửa Lỗi 1 Chạm',
      '0F766E',
      'F0FDFA',
      [
        ['Nút "Lưu Câu Này" & "Lưu Toàn Bộ Chỉnh Sửa"', 'Lưu ngay nội dung, công thức, đáp án, hình ảnh vừa sửa ở từng câu hỏi hoặc lưu toàn bộ đề chỉ với 1 chạm, giúp chuyển sang câu khác mà không bị mất hay trôi thay đổi.'],
        ['Phát Hiện Lỗi Thời Gian Thực & Sửa Nhanh 1 Chạm', 'Tự động chỉ rõ câu thiếu đáp án, cảnh báo câu Phần II có 4 Đúng/4 Sai, giới hạn 4 ký tự Phần III và hỗ trợ nút Tự Động Sửa Nhanh Tất Cả Lỗi.'],
      ],
      'Per-Question State Lock + Global Save Snapshot + Realtime AST Validator.'
    ),
    buildColoredFeatureFrameXml(
      'TÍNH NĂNG 07 (KHUNG XANH CHÀM SÂU)',
      'Khung Chỉnh Sửa Văn Bản Word Gốc & Dán Nhanh Trực Tiếp (Clipboard HTML Kèm Ảnh)',
      '4338CA',
      'EEF2FF',
      [
        ['Dán Nhanh Ctrl+V Từ Word Giữ Nguyên Ảnh & Công Thức', 'Giữ nguyên định dạng gạch chân, chữ đỏ, chỉ số trên/dưới (sub/sup) và cả hình ảnh minh họa khi copy-paste trực tiếp từ Microsoft Word.'],
        ['Sửa Văn Bản Nguồn Toàn Đề', 'Chỉnh sửa hàng loạt câu hỏi và biên dịch lại tức thì mà không làm mất hình ảnh đã gắn của từng câu.'],
      ],
      'HTML Clipboard Rich-Text & Image Parser + Live Source Re-compiler.'
    ),
    buildColoredFeatureFrameXml(
      'TÍNH NĂNG 08 (KHUNG HỒNG TÍM AI)',
      'AI Gemini Studio — Cụm 4 Luồng Chuyên Gia Tạo Đề Tương Đương Song Song',
      'A21CAF',
      'FDF4FF',
      [
        ['Tạo Đồng Thời 4 Đề Mới', 'Nhân bản 4 mã đề tương đương (201, 202, 203, 204) giữ nguyên ma trận nhận thức và tự động giải lại đáp số.'],
        ['Bảo Mật Zero-Trace', 'Tự động ẩn danh thông tin trường/kỳ thi và xóa bộ nhớ tạm sau khi tải đề.'],
      ],
      '4-Channel Parallel Gemini Engine + Nạp thẳng đề AI vào bộ trộn đề 1 chạm.'
    ),
    buildColoredFeatureFrameXml(
      'TÍNH NĂNG 09 (KHUNG XANH DA TRỜI)',
      'Khung Ma Trận & Bản Đặc Tả Chuẩn Công Văn 7991/BGDĐT-GDTrH',
      '0369A1',
      'F0F9FF',
      [
        ['Phụ Lục 1 & Phụ Lục 2 Chuẩn Bộ GD&ĐT', 'Phân bổ đúng tỷ lệ: Nhận biết 40% (4,0đ) — Thông hiểu 30% (3,0đ) — Vận dụng 30% (3,0đ).'],
        ['Xuất File Word Trình Ký BGH', 'Đầy đủ Quốc hiệu Tiêu ngữ và khung chữ ký Hiệu trưởng — Tổ trưởng — Giáo viên ra đề.'],
      ],
      'Theo đúng mẫu Công văn số 7991/BGDĐT-GDTrH ngày 20/12/2024.'
    ),
    buildColoredFeatureFrameXml(
      'TÍNH NĂNG 10 (KHUNG CAM NĂNG LƯỢNG)',
      'Bảng Ma Trận Đáp Án Đối Chiếu Đa Mã Đề Gọn Trên 1 Trang A4',
      'C2410C',
      'FFF7ED',
      [
        ['Tiết Kiệm 70% Diện Tích Giấy In', 'Xếp các mã đề (101, 102, 103, 104...) thành các cột song song đối chiếu theo từng câu hỏi.'],
        ['Chống Rối Mắt Tuyệt Đối', 'Phân màu rõ ràng các phương án A/B/C/D, chuỗi Đ-S-Đ-S và đáp số trả lời ngắn.'],
      ],
      'Cross-referencing Matrix Grid Layout vừa khít 1 trang A4.'
    ),
    buildColoredFeatureFrameXml(
      'TÍNH NĂNG 11 (KHUNG XANH LÁ MẠ)',
      'Kho Đề Mẫu Chuẩn 2025 (Đề Sinh Học 12 Cuối HK1 & Đề Tổng Hợp KHTN)',
      '4D7C0F',
      'F7FEE7',
      [
        ['Đề Mẫu Sinh Học 12 (28 Câu)', 'Đầy đủ sơ đồ DNA, Operon Lac, bài tập đột biến, quy luật Mendel, liên kết giới tính, ưu thế lai và 2 sơ đồ phả hệ.'],
        ['Đề Mẫu Tổng Hợp Toán - Lý - Hóa - Sinh', 'Đầy đủ đồ thị hàm số, hình học không gian, mạch điện và phản ứng hóa học.'],
      ],
      'Đính kèm sẵn 4 sơ đồ Vector SVG 300 DPI + Sạch 100% lỗi.'
    ),
    buildColoredFeatureFrameXml(
      'TÍNH NĂNG 12 (KHUNG XANH BĂNG)',
      'Tùy Chỉnh Thời Gian (Mặc Định 45 Phút), Kỳ Kiểm Tra Ôn Tập & Đóng Gói (.zip) Đồng Nhất',
      '0E7490',
      'ECFEFF',
      [
        ['Mặc Định Thông Minh: 45 Phút & Kỳ Kiểm Tra Ôn Tập', 'Thiết lập sẵn Thời gian làm bài mặc định 45 phút (tùy chỉnh linh hoạt 15p/45p/60p/90p) và Kỳ kiểm tra mặc định là "KIỂM TRA ÔN TẬP".'],
        ['Quy Chuẩn Tên File Tổng Ngắn Gọn & Đóng Gói 2 Thư Mục Rõ Ràng', 'Tự động đặt tên file tổng tải về: Môn [....]-KT [....]-dd-mm-yy.zip. Bên trong có đúng 2 thư mục: 1. Thư mục đề (Đề gốc, Đề 101, Đề 102...) và 2. Thư mục đáp án (Đáp án, Mã QR [...], Excel [...]).'],
      ],
      'Mặc định 45 phút · Kỳ kiểm tra ôn tập · Font Times New Roman 12pt chuẩn in ấn nhà trường.'
    ),
  ];

  const changelogBlocks =
    Array.isArray(features) && features.length > 0
      ? [
          h1('PHẦN IV. NHẬT KÝ CẬP NHẬT TÍNH NĂNG HỆ THỐNG MỚI NHẤT'),
          ...features.map((item: any) =>
            bullet(
              `[${item.version || 'v4.x'} - ${item.releaseDate || '2026'}] ${item.title || ''}`,
              `${item.description || ''} (Thông số: ${item.technicalSpec || 'Chuẩn OpenXML'})`,
              '1E3A8A'
            )
          ),
        ]
      : [];

  const contentBlocks = [
    titlePara,
    h1('PHẦN I. VAI TRÒ VÀ SỨ MỆNH CỐT LÕI CỦA HỆ THỐNG'),
    p('Hệ thống EduMix 2025 là Bộ vi xử lý, tự động chữa lỗi định dạng (Auto-Healing Pipeline 4 Engines), biên tập và chuẩn hóa tài liệu đề thi cấp độ chuyên sâu (Deep Exam Parser & Word XML Synthesizer), được xây dựng phục vụ Chương trình GDPT 2018, Công văn 7991/BGDĐT-GDTrH và Kỳ thi tốt nghiệp THPT cấu trúc mới.'),
    h1('PHẦN II. TRỌN BỘ 12 TÍNH NĂNG ĐỘT PHÁ (MỖI TÍNH NĂNG 1 KHUNG MÀU ĐỒNG BỘ)'),
    ...twelveFeatureFrames,
    h1('PHẦN III. QUY TRÌNH HƯỚNG DẪN SỬ DỤNG 6 BƯỚC THỰC CHIẾN'),
    bullet('Bước 1', 'Chuẩn bị file Word đề gốc (.docx/.doc), PDF hoặc chọn ngay Đề mẫu Sinh học 12 / Đề mẫu Tổng hợp KHTN.', '1D4ED8'),
    bullet('Bước 2', 'Bấm nút [Tải Word / PDF] hoặc dán trực tiếp nội dung từ Word (Ctrl+V). Hệ thống tự động chạy 4 Engine Auto-Healing khôi phục hình ảnh (kể cả WMF/EMF, ảnh dòng riêng, bảng 2 cột), bảng biểu và công thức Toán-Lý-Hóa-Sinh.', '047857'),
    bullet('Bước 3', 'Chỉnh sửa câu hỏi/đáp án, bấm [Lưu câu này] ở từng câu hoặc [Lưu Toàn Bộ Chỉnh Sửa] trên thanh công cụ để chuyển câu không bị mất dữ liệu.', 'B45309'),
    bullet('Bước 4', '(Tùy chọn) Mở AI Gemini Studio để nhân bản cùng lúc 4 đề tương đương mới.', 'A21CAF'),
    bullet('Bước 5', 'Thiết lập thông tin trường, môn, lớp, Thời gian làm bài (mặc định 45 phút), Kỳ kiểm tra (mặc định KIỂM TRA ÔN TẬP), chọn Phiếu trả lời trắc nghiệm (5 mẫu chuẩn có sẵn hoặc tải phiếu riêng .pdf/.jpg/.png) và bấm [Trộn Đề Ngay].', '6D28D9'),
    bullet('Bước 6', 'Quét trực tiếp Bộ 3 Mã QR (1. QM 2025, 2. TNMaker, 3. Azota), tải 3 file Excel (.xlsx), xuất Ma trận CV 7991 và bấm [Tải Bộ Đề (.zip)].', 'BE123C'),
    ...changelogBlocks,
  ];

  const bodyXml = contentBlocks.join('\n');

  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
  <w:body>
    ${bodyXml}
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const documentRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
</Relationships>`;

  zip.file('[Content_Types].xml', contentTypesXml);
  zip.file('_rels/.rels', relsXml);
  zip.file('word/document.xml', docXml);
  zip.file('word/_rels/document.xml.rels', documentRelsXml);

  return zip.generateAsync({ type: 'blob' });
}


