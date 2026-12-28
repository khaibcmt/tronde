import JSZip from 'jszip';
import mammoth from 'mammoth';
import {
  ExamImageAttachment,
  ExamQuestion,
  ExamStemTable,
  ExamTableCell,
  InlineImagePlacement,
  OptionPart1,
  PartType,
  SubItemPart2,
  ValidationIssue,
} from '../types/exam';
import {
  assignDeterministicImageTagsToQuestions,
  autoHealScientificAndStemText,
  decodeWordSymChar,
  enhanceAndCropExamImage,
  ExtractedShapePrimitive,
  renderGroupedShapesToFlatPngDataUrl,
  sanitizeSpecialCharsToUtf8,
} from './scientificExamProcessor';
import { defaultDocxAutoHealEngine } from './docxAutoHeal';
import { extractMathTypeTex } from './mathTypeTex';
import { convertWmfToSvg } from './wmfToSvg';
import { renderWordChartToSvgDataUrl } from './chartRenderer';

const RED_COLOR_HEXES = new Set([
  'FF0000',
  'C00000',
  'ED1C24',
  'EE0000',
  'CC0000',
  'RED',
  '#FF0000',
  '#C00000',
  '#ED1C24',
]);

export interface ParsedRun {
  text: string;
  isUnderline: boolean;
  isRed: boolean;
  isBold: boolean;
  hasFormula: boolean;
  vertAlign?: 'subscript' | 'superscript';
  images?: ExamImageAttachment[];
}

interface ParsedParagraph {
  fullText: string;
  runs: ParsedRun[];
  hasUnderline: boolean;
  hasRed: boolean;
  hasFormula: boolean;
  isAutoNumbered: boolean;
  numberingLevel?: number;
  images: ExamImageAttachment[];
  attachedTable?: ExamStemTable;
  rawFormulaXml?: string;
  formulaLatex?: string;
  hasFloatingAnchorImage?: boolean;
  floatingVerticalOffsetEmu?: number;
}

/**
 * Thuật toán phân loại độ dài phương án (Mục IV.1)
 * - < 15 ký tự: 1_ROW_4_COL (4 cột ngang trên 1 dòng)
 * - 15 - 35 ký tự: 2_ROW_2_COL (2 cột x 2 hàng)
 * - > 35 ký tự: 4_ROW_1_COL (4 dòng độc lập)
 */
export function computeAutoLayoutForOptions(
  options: OptionPart1[]
): '1_ROW_4_COL' | '2_ROW_2_COL' | '4_ROW_1_COL' {
  if (!options || options.length === 0) return '4_ROW_1_COL';
  const hasNewlineOrTallMath = options.some((o) =>
    /[\r\n]|\\(?:frac|dfrac|sqrt|int|sum|begin)/i.test(o.text)
  );
  if (hasNewlineOrTallMath) {
    return '4_ROW_1_COL';
  }
  const maxLen = Math.max(...options.map((o) => o.text.trim().length));
  if (maxLen <= 14) {
    return '1_ROW_4_COL';
  }
  if (maxLen <= 32) {
    return '2_ROW_2_COL';
  }
  return '4_ROW_1_COL';
}

/**
 * Đánh số lại từ Câu 1 ở mỗi phần hoặc đánh số liên tục
 */
export function recalculateQuestionNumbering(
  questions: ExamQuestion[],
  resetPerPart: boolean
): ExamQuestion[] {
  let continuousCounter = 1;
  const partCounters: Record<PartType, number> = {
    PART_1: 1,
    PART_2: 1,
    PART_3: 1,
    PART_4: 1,
  };

  return questions.map((q) => {
    const displayIndex = resetPerPart
      ? partCounters[q.part]++
      : continuousCounter++;
    const computedLayout =
      q.part === 'PART_1' && q.options
        ? computeAutoLayoutForOptions(q.options)
        : q.computedLayout;
    return {
      ...q,
      displayIndex,
      computedLayout,
    };
  });
}

/**
 * Bộ kiểm tra lỗi thông minh (Validator)
 */
/**
 * Một phương án / ý con có nội dung THẬT hay không:
 * - Có chữ (không phải chỉ dấu câu), HOẶC
 * - Có ảnh đính kèm (công thức MathType dạng hình SVG, đồ thị, hình vẽ...), HOẶC
 * - richHtml chứa ảnh hoặc chữ có nghĩa.
 * Phương án chỉ chứa công thức/hình (text rỗng vì nội dung nằm ở ảnh) thì
 * KHÔNG bị coi là "bỏ trống" — báo trống trong trường hợp đó là báo oan.
 */
export function hasMeaningfulOptionContent(item: {
  text?: string;
  richHtml?: string;
  images?: unknown[];
}): boolean {
  const t = (item.text || '').trim();
  if (t && !/^[.\-_:,;?!]+$/.test(t)) return true;
  if (item.images && item.images.length > 0) return true;
  const html = item.richHtml || '';
  if (html) {
    if (/<img\b/i.test(html)) return true;
    const plain = html.replace(/<[^>]+>/g, '').trim();
    if (plain && !/^[.\-_:,;?!]+$/.test(plain)) return true;
  }
  return false;
}

export function validateExamQuestions(
  questions: ExamQuestion[]
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  questions.forEach((q) => {
    if (isExamInstructionLine(q.stemText || '')) return;

    const partLabel =
      q.part === 'PART_1'
        ? 'Phần I'
        : q.part === 'PART_2'
        ? 'Phần II'
        : q.part === 'PART_3'
        ? 'Phần III'
        : 'Phần IV (Tự luận)';

    // Xung đột giữa dấu hiệu đáp án trong thân câu và bảng đáp án/lời giải:
    // hệ thống đã giữ nguyên dấu hiệu trong thân câu (không tự sửa bất cứ đáp
    // án nào) — cảnh báo này để giáo viên tự quyết định đáp án đúng.
    if (q.answerConflictNote) {
      issues.push({
        id: `issue-${q.id}-answer-conflict`,
        questionId: q.id,
        part: q.part,
        questionIndex: q.displayIndex,
        severity: 'WARNING',
        code: 'ANSWER_KEY_CONFLICT',
        message: `${partLabel} - Câu ${q.displayIndex}: ${q.answerConflictNote}`,
        suggestion: 'Đối chiếu với đề gốc và sửa đáp án ngay trong thẻ câu hỏi này nếu cần.',
      });
    }

    // Bắt lỗi MẤT CÔNG THỨC: vị trí công thức bị rơi khi đọc file được đánh dấu
    // [MẤT CÔNG THỨC] thay vì tự bịa nội dung thay thế — giáo viên phải bổ sung từ đề gốc.
    const allQuestionTexts = [
      q.stemText || '',
      ...(q.options || []).map((o) => o.text),
      ...(q.subItems || []).map((s) => s.text),
    ];
    if (allQuestionTexts.some((t) => t.includes(LOST_FORMULA_MARKER))) {
      issues.push({
        id: `issue-${q.id}-formula-lost`,
        questionId: q.id,
        part: q.part,
        questionIndex: q.displayIndex,
        severity: 'ERROR',
        code: 'FORMULA_CONTENT_LOST',
        message: `${partLabel} - Câu ${q.displayIndex}: Có công thức bị mất khi đọc file (đánh dấu ${LOST_FORMULA_MARKER}). Hệ thống không tự bịa công thức thay thế — giáo viên vui lòng bổ sung lại từ đề gốc!`,
        suggestion: `Mở đề gốc, chép lại công thức tại vị trí có dấu ${LOST_FORMULA_MARKER} rồi xóa dấu đánh dấu.`,
      });
    }

    // Câu dẫn có nhắc tới hình vẽ nhưng không có ảnh nào được gắn kèm
    // (tính cả ảnh ở phương án / ý con) — khi xuất bản hệ thống KHÔNG tự chèn hình giả.
    const totalAttachedImages =
      (q.images?.length || 0) +
      (q.options || []).reduce((acc, o) => acc + (o.images?.length || 0), 0) +
      (q.subItems || []).reduce((acc, s) => acc + (s.images?.length || 0), 0);
    if (
      totalAttachedImages === 0 &&
      /(?:như\s+hình\s+bên|như\s+Hình\s*\d+|tham\s+khảo\s+hình|nhìn\s+hình|quan\s+sát\s+hình|sơ\s+đồ\s+dưới\s+đây|đồ\s+thị\s+hình\s+bên)/i.test(
        q.stemText || ''
      )
    ) {
      issues.push({
        id: `issue-${q.id}-image-missing`,
        questionId: q.id,
        part: q.part,
        questionIndex: q.displayIndex,
        severity: 'WARNING',
        code: 'IMAGE_REFERENCED_BUT_MISSING',
        message: `${partLabel} - Câu ${q.displayIndex}: Câu dẫn có nhắc tới hình vẽ nhưng chưa có ảnh nào được gắn kèm. Khi xuất bản, hệ thống KHÔNG tự chèn hình minh họa giả — giáo viên vui lòng gắn ảnh thật!`,
        suggestion: 'Gắn ảnh/hình vẽ thật cho câu hỏi này trước khi trộn và xuất bản.',
      });
    }

    if (q.part === 'PART_1') {
      const opts = q.options || [];
      if (opts.length !== 4) {
        issues.push({
          id: `issue-${q.id}-incomplete`,
          questionId: q.id,
          part: q.part,
          questionIndex: q.displayIndex,
          severity: 'ERROR',
          code: 'P1_INCOMPLETE_OPTIONS',
          message: `${partLabel} - Câu ${q.displayIndex}: Không đủ 4 phương án A, B, C, D (hiện có ${opts.length}). Vui lòng bổ sung!`,
          suggestion: 'Bổ sung đủ 4 phương án A, B, C, D cho câu hỏi.',
        });
      }
      const emptyOpt = opts.find((o) => !hasMeaningfulOptionContent(o));
      if (emptyOpt) {
        issues.push({
          id: `issue-${q.id}-opt-empty-${emptyOpt.currentLabel}`,
          questionId: q.id,
          part: q.part,
          questionIndex: q.displayIndex,
          severity: 'ERROR',
          code: 'P1_INCOMPLETE_OPTIONS',
          message: `${partLabel} - Câu ${q.displayIndex}: Phương án ${emptyOpt.currentLabel}. đang bị bỏ trống nội dung. Giáo viên vui lòng bổ sung!`,
          suggestion: 'Nhập nội dung phương án bị thiếu trực tiếp trên thẻ câu hỏi.',
        });
      }

      const correctOpts = opts.filter((o) => o.isCorrect);
      if (correctOpts.length === 0) {
        issues.push({
          id: `issue-${q.id}-missing`,
          questionId: q.id,
          part: q.part,
          questionIndex: q.displayIndex,
          severity: 'ERROR',
          code: 'P1_MISSING_CORRECT',
          message: `${partLabel} - Câu ${q.displayIndex}: Thiếu đáp án đúng từ đề gốc (Hệ thống tuyệt đối không tự bịa đáp án). Giáo viên vui lòng chọn đáp án!`,
          suggestion: 'Click chọn 1 đáp án chuẩn A, B, C hoặc D trên thẻ câu hỏi.',
        });
      } else if (correctOpts.length > 1) {
        const labels = correctOpts.map((o) => o.currentLabel).join(', ');
        issues.push({
          id: `issue-${q.id}-multiple`,
          questionId: q.id,
          part: q.part,
          questionIndex: q.displayIndex,
          severity: 'ERROR',
          code: 'P1_MULTIPLE_CORRECT',
          message: `${partLabel} - Câu ${q.displayIndex}: Đang chọn ${correctOpts.length} phương án đúng (${labels}). Giáo viên vui lòng kiểm tra và chỉ chọn 1 đáp án đúng!`,
          suggestion: 'Chỉ giữ lại duy nhất 1 phương án đúng ở Phần I.',
        });
      }
    } else if (q.part === 'PART_2') {
      const subs = q.subItems || [];
      if (subs.length !== 4) {
        issues.push({
          id: `issue-${q.id}-p2-incomplete`,
          questionId: q.id,
          part: q.part,
          questionIndex: q.displayIndex,
          severity: 'ERROR',
          code: 'P2_INCOMPLETE_SUBITEMS',
          message: `${partLabel} - Câu ${q.displayIndex}: Không đủ 4 lệnh hỏi con a), b), c), d) (hiện có ${subs.length}). Vui lòng bổ sung!`,
          suggestion: 'Bổ sung đủ 4 ý a), b), c), d) cho câu hỏi Đúng/Sai.',
        });
      } else {
        const emptySub = subs.find((s) => !hasMeaningfulOptionContent(s));
        if (emptySub) {
          issues.push({
            id: `issue-${q.id}-p2-empty`,
            questionId: q.id,
            part: q.part,
            questionIndex: q.displayIndex,
            severity: 'ERROR',
            code: 'P2_INCOMPLETE_SUBITEMS',
            message: `${partLabel} - Câu ${q.displayIndex}: Ý ${emptySub.currentLabel}) đang bị bỏ trống nội dung. Giáo viên vui lòng bổ sung!`,
            suggestion: 'Nhập nội dung mệnh đề phát biểu cho ý bị trống.',
          });
        }

        const trueCount = subs.filter((s) => s.isTrue).length;
        if (trueCount === 4) {
          issues.push({
            id: `issue-${q.id}-p2-all-true`,
            questionId: q.id,
            part: q.part,
            questionIndex: q.displayIndex,
            severity: 'ERROR',
            code: 'P2_ALL_TRUE',
            message: `${partLabel} - Câu ${q.displayIndex}: Có cả 4 ý a), b), c), d) đều là ĐÚNG (4 Đúng). Giáo viên vui lòng kiểm tra và chỉnh sửa lại đáp án!`,
            suggestion: 'Kiểm tra lại từng ý a), b), c), d) và bấm nút Đúng (Đ) / Sai (S) để điều chỉnh đáp án chuẩn.',
          });
        } else if (trueCount === 0) {
          issues.push({
            id: `issue-${q.id}-p2-all-false`,
            questionId: q.id,
            part: q.part,
            questionIndex: q.displayIndex,
            severity: 'ERROR',
            code: 'P2_ALL_FALSE',
            message: `${partLabel} - Câu ${q.displayIndex}: Có cả 4 ý a), b), c), d) đều là SAI (4 Sai — hoặc đề gốc chưa đánh dấu đáp án). Giáo viên vui lòng bổ sung và chỉnh sửa!`,
            suggestion: 'Giáo viên vui lòng bấm chọn Đúng (Đ) / Sai (S) chuẩn cho từng ý a), b), c), d).',
          });
        }
      }
    } else if (q.part === 'PART_3') {
      const ans = (q.shortAnswer || '').trim();
      if (!ans) {
        issues.push({
          id: `issue-${q.id}-p3-missing`,
          questionId: q.id,
          part: q.part,
          questionIndex: q.displayIndex,
          severity: 'ERROR',
          code: 'P3_MISSING_SHORT_ANSWER',
          message: `${partLabel} - Câu ${q.displayIndex}: Thiếu đáp án trả lời ngắn (Hệ thống tuyệt đối không tự bịa đáp án). Giáo viên vui lòng bổ sung!`,
          suggestion: 'Nhập đáp số chuẩn (tối đa 4 ký tự kể cả dấu "-" và dấu ",") vào ô Đáp số.',
        });
      } else {
        if (ans.length > 4) {
          issues.push({
            id: `issue-${q.id}-p3-max-len`,
            questionId: q.id,
            part: q.part,
            questionIndex: q.displayIndex,
            severity: 'ERROR',
            code: 'P3_EXCEEDS_MAX_LENGTH',
            message: `${partLabel} - Câu ${q.displayIndex}: Đáp số "${ans}" có ${ans.length} ký tự — vượt quá quy định bắt buộc tối đa 4 chữ số/ký tự (kể cả dấu "-" và dấu ",")!`,
            suggestion: 'Giáo viên vui lòng làm tròn hoặc chỉnh sửa đáp số về tối đa 4 ký tự (VD: 28,1 hoặc -1,5) khớp với 4 ô Phiếu trả lời trắc nghiệm.',
          });
        }
        if (!/^-?\d+([.,]\d+)?$/.test(ans)) {
          issues.push({
            id: `issue-${q.id}-p3-format`,
            questionId: q.id,
            part: q.part,
            questionIndex: q.displayIndex,
            severity: 'ERROR',
            code: 'P3_INVALID_FORMAT',
            message: `${partLabel} - Câu ${q.displayIndex}: Đáp số "${ans}" sai định dạng! Bắt buộc chỉ gồm chữ số (0-9), dấu "-" và dấu "," (tối đa 4 ký tự).`,
            suggestion: 'Chỉnh sửa đáp số trả lời ngắn chỉ gồm chữ số, dấu "-" và dấu ",".',
          });
        }
      }
    }
  });

  return issues;
}

/**
 * Kiểm tra mã màu Hex có phải là tông màu Đỏ (Red / Dark Red / Crimson / Scarlet) trong Word hay không
 */
function isRedHexColor(rawHex: string): boolean {
  const clean = rawHex.replace(/^#/, '').toUpperCase().trim();
  if (!clean || clean === 'AUTO' || clean === '000000') return false;
  if (RED_COLOR_HEXES.has(clean)) return true;
  if (/^[0-9A-F]{6}$/.test(clean)) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    if (r >= 150 && g <= 95 && b <= 95 && r > g * 1.8 && r > b * 1.8) {
      return true;
    }
  }
  return false;
}

/**
 * Tiền xử lý mảng runs của một đoạn văn:
 * Khi phát hiện ký tự đầu của ý a), b), c), d) hoặc A., B., C., D. (dù chỉ gạch chân/tô đỏ mỗi chữ cái 'a',
 * hoặc chỉ dấu ')', hoặc cả 'a) ') có isUnderline hoặc isRed -> tự động gắn cờ '*' ngay trước nhãn
 * để bộ tách câu phía sau nhận diện chính xác 100% đáp án ĐÚNG mà không bao giờ bị rơi mất!
 */
function injectFormattingMarkersIntoRuns(runs: ParsedRun[]): ParsedRun[] {
  if (!runs || runs.length === 0) return [];
  const fullText = runs.map((r) => r.text).join('');
  const trimmedFull = fullText.trim();
  if (!trimmedFull) return runs.map((r) => ({ ...r }));

  // Trường hợp ô bảng độc lập chỉ chứa đúng nhãn "A.", "B.", "a)", "b)"
  const isStandaloneLabelCell = /^[a-dA-D]\s*[).:]?$/.test(trimmedFull);

  // Tìm tất cả các vị trí xuất hiện nhãn a), b), c), d) hoặc A., B., C., D.
  const prefixRegex = /(?:^|[\s\t\n.;:?!])([a-dA-D])(\s*[).:]\s*)/g;
  const markPositions = new Set<number>();
  const trimmedRightLen = fullText.trimEnd().length;

  let m: RegExpExecArray | null;
  while ((m = prefixRegex.exec(fullText)) !== null) {
    const fullMatch = m[0];
    const letter = m[1];
    const suffix = m[2];
    const letterOffset = fullMatch.lastIndexOf(letter + suffix);
    const letterStart = m.index + (letterOffset >= 0 ? letterOffset : 0);
    const prefixEnd = letterStart + letter.length + suffix.length;

    // Nếu trước chữ cái đã có dấu * hoặc # thì bỏ qua
    if (letterStart > 0 && (fullText[letterStart - 1] === '*' || fullText[letterStart - 1] === '#')) {
      continue;
    }

    const isAtParagraphStart = fullText.slice(0, letterStart).trim().length === 0;

    // Không bao giờ gắn cờ '*' cho chữ cái nằm ở cuối câu (VD: "...cặp G - C." hoặc "...nhóm gene Z, Y, A.")
    if (!isStandaloneLabelCell && prefixEnd >= trimmedRightLen) {
      continue;
    }

    // Nếu nhãn nằm giữa dòng (không phải đầu đoạn văn), kiểm tra chặt để tránh nhầm ký hiệu sinh/hóa học
    if (!isAtParagraphStart) {
      const beforeSlice = fullText.slice(0, letterStart);
      if (
        /[-–—,/]\s*$/.test(beforeSlice) ||
        /\b(?:cặp|loại|nhóm|gene|gen|allele|mạch|vitamin|hình|bậc|nhóm\s+máu)\s+$/i.test(beforeSlice)
      ) {
        continue;
      }
      // Giữa dòng bắt buộc phải có khoảng trắng/tab sau dấu chấm/ngoặc (VD: "B. Nội dung" hoặc "b) Nội dung")
      if (!/\s$/.test(suffix)) {
        continue;
      }
    }

    // Kiểm tra xem trong phạm vi [letterStart, prefixEnd] (bao gồm chữ cái a/b/c/d, dấu ngoặc ')' và khoảng trắng sát sau)
    // có bất kỳ run nào mang thuộc tính isUnderline hoặc isRed hay không
    let cursor = 0;
    let hasHighlightInPrefix = false;
    for (const r of runs) {
      const rStart = cursor;
      const rEnd = cursor + r.text.length;
      cursor = rEnd;
      if (rEnd > letterStart && rStart < prefixEnd) {
        if (r.isUnderline || r.isRed) {
          hasHighlightInPrefix = true;
          break;
        }
      }
    }

    if (hasHighlightInPrefix) {
      markPositions.add(letterStart);
    }

    if (m.index === prefixRegex.lastIndex) {
      prefixRegex.lastIndex++;
    }
  }

  if (markPositions.size === 0) {
    return runs.map((r) => ({ ...r }));
  }

  // Chèn ký tự '*' vào đúng vị trí letterStart trong mảng runs
  const updatedRuns: ParsedRun[] = [];
  let cursor = 0;
  for (const r of runs) {
    const rStart = cursor;
    const rEnd = cursor + r.text.length;
    cursor = rEnd;

    let modifiedText = '';
    for (let i = 0; i < r.text.length; i++) {
      const globalCharIdx = rStart + i;
      if (markPositions.has(globalCharIdx)) {
        modifiedText += '*';
      }
      modifiedText += r.text[i];
    }

    updatedRuns.push({
      ...r,
      text: modifiedText,
    });
  }

  return updatedRuns;
}

function inspectRunProperties(rPr: Element | null, paraRPr?: Element | null): {
  isUnderline: boolean;
  isRed: boolean;
  isBold: boolean;
  vertAlign?: 'subscript' | 'superscript';
} {
  if (!rPr && !paraRPr) return { isUnderline: false, isRed: false, isBold: false };

  let isUnderline = false;
  let isRed = false;
  let isBold = false;
  let vertAlign: 'subscript' | 'superscript' | undefined;

  const inspectContainer = (container: Element | null) => {
    if (!container) return;
    const allNodes = container.getElementsByTagName('*');
    for (let i = 0; i < allNodes.length; i++) {
      const node = allNodes[i];
      const tag = (node.localName || node.tagName.split(':').pop() || '').toLowerCase();
      const val = (
        node.getAttribute('w:val') ??
        node.getAttribute('val') ??
        ''
      ).trim();

      if (tag === 'u') {
        const lowerVal = val.toLowerCase();
        if (!lowerVal || (lowerVal !== 'none' && lowerVal !== 'false' && lowerVal !== '0')) {
          isUnderline = true;
        }
      } else if (tag === 'color') {
        if (isRedHexColor(val)) {
          isRed = true;
        }
      } else if (tag === 'b') {
        const lowerVal = val.toLowerCase();
        if (!lowerVal || (lowerVal !== 'false' && lowerVal !== '0')) {
          isBold = true;
        }
      } else if (tag === 'vertalign') {
        const lowerVal = val.toLowerCase();
        if (lowerVal === 'subscript' || lowerVal === 'superscript') {
          vertAlign = lowerVal;
        }
      }
    }
  };

  inspectContainer(rPr);

  return { isUnderline, isRed, isBold, vertAlign };
}

/**
 * Chuyển đổi toàn diện công thức OMML (<m:oMath> hoặc <m:oMathPara>) sang chuỗi chuẩn LaTeX:
 * Hỗ trợ: Phân số, Căn bậc n, Tích phân, Tổng, Giới hạn, Véc-tơ, Ma trận, Hệ phương trình, Chỉ số trên/dưới, Mũi tên điều kiện Hóa học
 */
function ommlToLatex(mathNode: Element): string {
  const getDirectChildByLocalName = (parent: Element, localName: string): Element | null => {
    for (let i = 0; i < parent.childNodes.length; i++) {
      const ch = parent.childNodes[i] as Element;
      if (ch.tagName && (ch.localName || ch.tagName.split(':').pop() || '').toLowerCase() === localName.toLowerCase()) {
        return ch;
      }
    }
    return parent.getElementsByTagName(`m:${localName}`)[0] || null;
  };

  function walk(node: Node): string {
    if (node.nodeType === Node.TEXT_NODE) {
      return node.textContent || '';
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return '';

    const el = node as Element;
    const tag = (el.localName || el.tagName.replace(/^m:/, '')).toLowerCase();

    switch (tag) {
      case 't':
        return el.textContent || '';
      case 'f': {
        const num = getDirectChildByLocalName(el, 'num');
        const den = getDirectChildByLocalName(el, 'den');
        const numText = num ? walk(num) : '';
        const denText = den ? walk(den) : '';
        return `\\frac{${numText.trim()}}{${denText.trim()}}`;
      }
      case 'ssup': {
        const e = getDirectChildByLocalName(el, 'e');
        const sup = getDirectChildByLocalName(el, 'sup');
        const eText = e ? walk(e).trim() : '';
        const supText = sup ? walk(sup).trim() : '';
        return `{${eText}}^{${supText}}`;
      }
      case 'ssub': {
        const e = getDirectChildByLocalName(el, 'e');
        const sub = getDirectChildByLocalName(el, 'sub');
        const eText = e ? walk(e).trim() : '';
        const subText = sub ? walk(sub).trim() : '';
        return `{${eText}}_{${subText}}`;
      }
      case 'ssubsup': {
        const e = getDirectChildByLocalName(el, 'e');
        const sub = getDirectChildByLocalName(el, 'sub');
        const sup = getDirectChildByLocalName(el, 'sup');
        const eText = e ? walk(e).trim() : '';
        const subText = sub ? walk(sub).trim() : '';
        const supText = sup ? walk(sup).trim() : '';
        return `{${eText}}_{${subText}}^{${supText}}`;
      }
      case 'rad': {
        const deg = getDirectChildByLocalName(el, 'deg');
        const e = getDirectChildByLocalName(el, 'e');
        const degText = deg ? walk(deg).trim() : '';
        const eText = e ? walk(e).trim() : '';
        return degText ? `\\sqrt[${degText}]{${eText}}` : `\\sqrt{${eText}}`;
      }
      case 'nary': {
        const naryPr = getDirectChildByLocalName(el, 'naryPr');
        const chrNode = naryPr ? getDirectChildByLocalName(naryPr, 'chr') : null;
        const chrVal = chrNode ? (chrNode.getAttribute('m:val') || chrNode.getAttribute('val') || '∫') : '∫';
        const sub = getDirectChildByLocalName(el, 'sub');
        const sup = getDirectChildByLocalName(el, 'sup');
        const e = getDirectChildByLocalName(el, 'e');
        const subText = sub ? walk(sub).trim() : '';
        const supText = sup ? walk(sup).trim() : '';
        const eText = e ? walk(e).trim() : '';
        const opCmd =
          chrVal === '∑'
            ? '\\sum'
            : chrVal === '∏'
            ? '\\prod'
            : chrVal === '∮'
            ? '\\oint'
            : '\\int';
        const subPart = subText ? `_{${subText}}` : '';
        const supPart = supText ? `^{${supText}}` : '';
        return `${opCmd}${subPart}${supPart}{${eText}}`;
      }
      case 'limlow': {
        const e = getDirectChildByLocalName(el, 'e');
        const lim = getDirectChildByLocalName(el, 'lim');
        const eText = e ? walk(e).trim() : '';
        const limText = lim ? walk(lim).trim() : '';
        if (/^lim$/i.test(eText)) {
          return `\\lim_{${limText}}`;
        }
        return `{${eText}}_{${limText}}`;
      }
      case 'limupp': {
        const e = getDirectChildByLocalName(el, 'e');
        const lim = getDirectChildByLocalName(el, 'lim');
        const eText = e ? walk(e).trim() : '';
        const limText = lim ? walk(lim).trim() : '';
        if (eText.includes('⇌') || eText.includes('rightleftharpoons')) {
          return `\\xrightleftharpoons{${limText}}`;
        }
        if (eText.includes('→') || eText.includes('rightarrow') || eText.includes('->')) {
          return `\\xrightarrow{${limText}}`;
        }
        return `{${eText}}^{${limText}}`;
      }
      case 'acc': {
        const accPr = getDirectChildByLocalName(el, 'accPr');
        const chrNode = accPr ? getDirectChildByLocalName(accPr, 'chr') : null;
        const chrVal = chrNode ? (chrNode.getAttribute('m:val') || chrNode.getAttribute('val') || '→') : '→';
        const e = getDirectChildByLocalName(el, 'e');
        const eText = e ? walk(e).trim() : '';
        if (chrVal === '¯' || chrVal === '_' || chrVal === '\u0304' || chrVal === '\u0305') {
          return `\\overline{${eText}}`;
        }
        if (chrVal === 'ˆ' || chrVal === '^' || chrVal === '\u0302') {
          return eText.length > 1 ? `\\widehat{${eText}}` : `\\hat{${eText}}`;
        }
        if (eText.length > 1) return `\\overrightarrow{${eText}}`;
        return `\\vec{${eText}}`;
      }
      case 'bar': {
        const barPr = getDirectChildByLocalName(el, 'barPr');
        const posNode = barPr ? getDirectChildByLocalName(barPr, 'pos') : null;
        const posVal = posNode ? (posNode.getAttribute('m:val') || posNode.getAttribute('val') || 'top') : 'top';
        const e = getDirectChildByLocalName(el, 'e');
        const eText = e ? walk(e).trim() : '';
        return posVal === 'bot' ? `\\underline{${eText}}` : `\\overline{${eText}}`;
      }
      case 'spre': {
        const sub = getDirectChildByLocalName(el, 'sub');
        const sup = getDirectChildByLocalName(el, 'sup');
        const e = getDirectChildByLocalName(el, 'e');
        const subText = sub ? walk(sub).trim() : '';
        const supText = sup ? walk(sup).trim() : '';
        const eText = e ? walk(e).trim() : '';
        return `{}_{${subText}}^{${supText}}{${eText}}`;
      }
      case 'func': {
        const fName = getDirectChildByLocalName(el, 'fName');
        const e = getDirectChildByLocalName(el, 'e');
        const fnText = fName ? walk(fName).trim() : '';
        const eText = e ? walk(e).trim() : '';
        const cleanFn = /^(sin|cos|tan|cot|arcsin|arccos|arctan|ln|log|lim|max|min)$/i.test(fnText)
          ? `\\${fnText.toLowerCase()}`
          : fnText;
        return `${cleanFn}{${eText}}`;
      }
      case 'groupchr': {
        const e = getDirectChildByLocalName(el, 'e');
        const eText = e ? walk(e).trim() : '';
        return `\\underbrace{${eText}}`;
      }
      case 'd': {
        const dPr = getDirectChildByLocalName(el, 'dPr');
        const begNode = dPr ? getDirectChildByLocalName(dPr, 'begChr') : null;
        const endNode = dPr ? getDirectChildByLocalName(dPr, 'endChr') : null;
        const begChr = begNode ? (begNode.getAttribute('m:val') ?? begNode.getAttribute('val') ?? '(') : '(';
        const endChr = endNode ? (endNode.getAttribute('m:val') ?? endNode.getAttribute('val') ?? ')') : ')';

        const eNodes: Element[] = [];
        for (let i = 0; i < el.childNodes.length; i++) {
          const ch = el.childNodes[i] as Element;
          if (ch.tagName && (ch.localName || ch.tagName.split(':').pop() || '').toLowerCase() === 'e') {
            eNodes.push(ch);
          }
        }
        const inner = eNodes.map((n) => walk(n).trim()).join(', ');
        if (begChr === '{' && !endChr) {
          return `\\begin{cases} ${inner} \\end{cases}`;
        }
        return `${begChr}${inner}${endChr}`;
      }
      case 'eqarr': {
        const rows: string[] = [];
        for (let i = 0; i < el.childNodes.length; i++) {
          const ch = el.childNodes[i] as Element;
          if (ch.tagName && (ch.localName || ch.tagName.split(':').pop() || '').toLowerCase() === 'e') {
            rows.push(walk(ch).trim());
          }
        }
        return rows.join(' \\\\ ');
      }
      case 'm': {
        const rows: string[] = [];
        for (let i = 0; i < el.childNodes.length; i++) {
          const mr = el.childNodes[i] as Element;
          if (mr.tagName && (mr.localName || mr.tagName.split(':').pop() || '').toLowerCase() === 'mr') {
            const cells: string[] = [];
            for (let j = 0; j < mr.childNodes.length; j++) {
              const cell = mr.childNodes[j] as Element;
              if (cell.tagName && (cell.localName || cell.tagName.split(':').pop() || '').toLowerCase() === 'e') {
                cells.push(walk(cell).trim());
              }
            }
            rows.push(cells.join(' & '));
          }
        }
        return `\\begin{pmatrix} ${rows.join(' \\\\ ')} \\end{pmatrix}`;
      }
      default: {
        let childAcc = '';
        for (let i = 0; i < el.childNodes.length; i++) {
          childAcc += walk(el.childNodes[i]);
        }
        return childAcc;
      }
    }
  }

  const rawLatex = walk(mathNode).trim();
  return rawLatex.replace(/\s+/g, ' ');
}

/**
 * Tìm kích thước hiển thị (widthTwips, heightTwips) gần nhất của phần tử ảnh từ wp:extent hoặc v:shape style
 */
function resolveImageDimensionsTwips(
  imgEl: Element,
  fallbackContainer: Element
): { widthTwips?: number; heightTwips?: number } {
  let widthTwips: number | undefined;
  let heightTwips: number | undefined;

  let curr: Element | null = imgEl;
  while (curr && curr !== fallbackContainer.parentElement) {
    const tag = getLocalTagName(curr);
    if (tag === 'inline' || tag === 'anchor' || tag === 'drawing' || tag === 'pict' || tag === 'shape') {
      // 1. Kiểm tra thẻ extent (cx, cy tính bằng EMU: 1 twip = 635 EMU)
      const allChildren = curr.getElementsByTagName('*');
      for (let i = 0; i < allChildren.length; i++) {
        const ch = allChildren[i];
        if (getLocalTagName(ch) === 'extent') {
          const cx = parseInt(ch.getAttribute('cx') || '0', 10);
          const cy = parseInt(ch.getAttribute('cy') || '0', 10);
          if (cx > 0) widthTwips = Math.round(cx / 635);
          if (cy > 0) heightTwips = Math.round(cy / 635);
          if (widthTwips && heightTwips) {
            return { widthTwips, heightTwips };
          }
        }
      }

      // 2. Kiểm tra thuộc tính style="width:...pt/px/in/cm;height:...pt/px/in/cm" trên v:shape
      const styleAttr = curr.getAttribute('style') || '';
      if (styleAttr) {
        const parseCssLenToTwips = (valStr: string, unit: string): number => {
          const v = parseFloat(valStr);
          if (isNaN(v) || v <= 0) return 0;
          const u = unit.toLowerCase();
          if (u === 'in') return Math.round(v * 1440);
          if (u === 'cm') return Math.round((v / 2.54) * 1440);
          if (u === 'mm') return Math.round((v / 25.4) * 1440);
          if (u === 'px') return Math.round(v * 15);
          return Math.round(v * 20); // pt mặc định (1pt = 20 twips)
        };
        const wMatch = styleAttr.match(/(?:^|;|\s)width\s*:\s*(\d+(?:\.\d+)?)\s*(pt|px|in|cm|mm)?/i);
        const hMatch = styleAttr.match(/(?:^|;|\s)height\s*:\s*(\d+(?:\.\d+)?)\s*(pt|px|in|cm|mm)?/i);
        if (wMatch) {
          const wt = parseCssLenToTwips(wMatch[1], wMatch[2] || 'pt');
          if (wt > 0) widthTwips = wt;
        }
        if (hMatch) {
          const ht = parseCssLenToTwips(hMatch[1], hMatch[2] || 'pt');
          if (ht > 0) heightTwips = ht;
        }
        if (widthTwips && heightTwips) {
          return { widthTwips, heightTwips };
        }
      }
    }
    curr = curr.parentElement;
  }

  return { widthTwips, heightTwips };
}

/**
 * ENGINE 1.1a & 1.1b:
 * Trích xuất ảnh từ node drawing / pict / object / AlternateContent trong Word (không phụ thuộc tiền tố namespace), đồng thời:
 * - Hỗ trợ <mc:AlternateContent>: Ưu tiên lấy ảnh trong <mc:Choice>; nếu <mc:Choice> là shape/canvas không có ảnh bitmap thì tự động lấy ảnh preview trong <mc:Fallback>
 * - Bắt trọn mọi thẻ chứa liên kết ảnh: blip, svgBlip, imgLayer, imagedata, fill
 * - Chống trích xuất trùng lặp bằng consumedNodes (WeakSet) và bộ lọc dataUrl/rId
 */
function extractImagesFromElement(
  container: Element,
  mediaMap: Map<string, { dataUrl: string; fileName: string }>,
  consumedNodes?: WeakSet<Element>,
  allowNestedParagraphs = false
): ExamImageAttachment[] {
  const images: ExamImageAttachment[] = [];
  const seenRIds = new Set<string>();
  const seenDataUrls = new Set<string>();

  const tryExtractFromImageNode = (el: Element) => {
    if (consumedNodes?.has(el)) return;
    const tag = getLocalTagName(el);
    if (
      tag !== 'blip' &&
      tag !== 'svgblip' &&
      tag !== 'imglayer' &&
      tag !== 'imagedata' &&
      tag !== 'fill' &&
      tag !== 'chart'
    ) {
      return;
    }

    const rId =
      el.getAttribute('r:embed') ||
      el.getAttribute('embed') ||
      el.getAttribute('r:id') ||
      el.getAttribute('o:relid') ||
      el.getAttribute('r:link') ||
      el.getAttribute('link') ||
      (tag !== 'fill' ? el.getAttribute('id') : '') ||
      '';

    if (!rId || !mediaMap.has(rId)) return;
    consumedNodes?.add(el);

    const media = mediaMap.get(rId)!;
    if (seenRIds.has(rId) || seenDataUrls.has(media.dataUrl)) {
      return;
    }
    seenRIds.add(rId);
    seenDataUrls.add(media.dataUrl);

    const { widthTwips, heightTwips } = resolveImageDimensionsTwips(el, container);
    images.push({
      id: `img-${rId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      dataUrl: media.dataUrl,
      fileName: media.fileName,
      widthTwips,
      heightTwips,
      aspectRatio:
        widthTwips && heightTwips && heightTwips > 0
          ? widthTwips / heightTwips
          : undefined,
    });
  };

  const walkNode = (node: Element) => {
    const tag = getLocalTagName(node);

    // Không đi xuyên vào <w:p> hoặc <w:tbl> con (trừ khi được yêu cầu) để mỗi đoạn văn tự quản lý ảnh của chính nó
    if (
      node !== container &&
      !allowNestedParagraphs &&
      (tag === 'p' || tag === 'tbl')
    ) {
      return;
    }

    // Xử lý thông minh <mc:AlternateContent>: thử <mc:Choice> trước, nếu không có ảnh mới dùng <mc:Fallback>
    if (tag === 'alternatecontent') {
      const choiceEls: Element[] = [];
      const fallbackEls: Element[] = [];
      for (let i = 0; i < node.childNodes.length; i++) {
        const ch = node.childNodes[i] as Element;
        if (!ch.tagName) continue;
        const cTag = getLocalTagName(ch);
        if (cTag === 'choice') choiceEls.push(ch);
        else if (cTag === 'fallback') fallbackEls.push(ch);
      }

      const beforeCount = images.length;
      for (const chEl of choiceEls) {
        walkNode(chEl);
      }
      // Nếu <mc:Choice> đã trích xuất được ảnh hợp lệ, đánh dấu các node ảnh trong <mc:Fallback> là đã xử lý để không bị lặp
      if (images.length > beforeCount) {
        if (consumedNodes) {
          for (const fbEl of fallbackEls) {
            const fbAll = fbEl.getElementsByTagName('*');
            for (let k = 0; k < fbAll.length; k++) {
              consumedNodes.add(fbAll[k]);
            }
          }
        }
      } else {
        // Nếu <mc:Choice> là shape/canvas không có ảnh trong mediaMap -> Lấy ảnh raster preview từ <mc:Fallback>!
        for (const fbEl of fallbackEls) {
          walkNode(fbEl);
        }
      }
      return;
    }

    tryExtractFromImageNode(node);

    for (let i = 0; i < node.childNodes.length; i++) {
      const child = node.childNodes[i] as Element;
      if (child.tagName) {
        walkNode(child);
      }
    }
  };

  walkNode(container);
  return images;
}

/**
 * Kiểm tra xem đoạn văn <w:p> có chứa ảnh trôi nổi (<wp:anchor> hoặc VML position:absolute) bị lệch tọa độ hay không
 */
function inspectFloatingAnchorInParagraph(pNode: Element): {
  hasFloatingAnchor: boolean;
  verticalOffsetEmu: number;
} {
  let hasFloatingAnchor = false;
  let verticalOffsetEmu = 0;

  const allNodes = pNode.getElementsByTagName('*');
  for (let i = 0; i < allNodes.length; i++) {
    const el = allNodes[i];
    const tag = getLocalTagName(el);
    if (tag === 'anchor') {
      hasFloatingAnchor = true;
      const children = el.getElementsByTagName('*');
      for (let j = 0; j < children.length; j++) {
        if (getLocalTagName(children[j]) === 'positionv') {
          const posVChildren = children[j].getElementsByTagName('*');
          for (let k = 0; k < posVChildren.length; k++) {
            if (getLocalTagName(posVChildren[k]) === 'posoffset' && posVChildren[k].textContent) {
              const parsed = parseInt(posVChildren[k].textContent!.trim(), 10);
              if (!isNaN(parsed)) {
                verticalOffsetEmu = parsed;
                break;
              }
            }
          }
        }
      }
    } else if (tag === 'shape') {
      const styleAttr = el.getAttribute('style') || '';
      if (/position\s*:\s*absolute/i.test(styleAttr)) {
        hasFloatingAnchor = true;
        const topMatch = styleAttr.match(/(?:margin-top|top)\s*:\s*(-?\d+(?:\.\d+)?)pt/i);
        if (topMatch) {
          verticalOffsetEmu = Math.round(parseFloat(topMatch[1]) * 12700);
          break;
        }
      }
    }
  }

  return { hasFloatingAnchor, verticalOffsetEmu };
}

/**
 * ENGINE 1.1b: Tự động gom mảnh sơ đồ (Auto-Grouping) trong đoạn văn Word
 * Quét các shape vẽ rời rạc (v:group, wpg:wgp, v:rect, v:roundrect, v:oval, v:line, wps:wsp) không phải ảnh bitmap
 * và gộp (merge) lại thành 1 khung Canvas duy nhất xuất ra ảnh PNG phẳng.
 */
function tryAutoGroupVectorShapesInParagraph(
  pNode: Element
): ExamImageAttachment | null {
  const primitives: ExtractedShapePrimitive[] = [];
  const allNodes = pNode.getElementsByTagName('*');

  let hasGroupContainer = false;
  let shapeIndex = 0;

  for (let i = 0; i < allNodes.length; i++) {
    const el = allNodes[i];
    const tag = getLocalTagName(el);

    if (tag === 'group' || tag === 'wgp') {
      hasGroupContainer = true;
      continue;
    }

    const hasInnerBitmap = Array.from(el.getElementsByTagName('*')).some((sub) => {
      const sTag = getLocalTagName(sub);
      return sTag === 'blip' || sTag === 'imagedata' || sTag === 'svgblip' || sTag === 'chart';
    });

    if (
      !hasInnerBitmap &&
      (tag === 'rect' ||
        tag === 'roundrect' ||
        tag === 'oval' ||
        tag === 'line' ||
        tag === 'wsp' ||
        tag === 'shape')
    ) {
      const styleStr = el.getAttribute('style') || '';
      const leftM = styleStr.match(/left\s*:\s*(-?\d+(?:\.\d+)?)/i);
      const topM = styleStr.match(/top\s*:\s*(-?\d+(?:\.\d+)?)/i);
      const widthM = styleStr.match(/width\s*:\s*(\d+(?:\.\d+)?)/i);
      const heightM = styleStr.match(/height\s*:\s*(\d+(?:\.\d+)?)/i);

      const x = leftM ? parseFloat(leftM[1]) : (shapeIndex % 3) * 155;
      const y = topM ? parseFloat(topM[1]) : Math.floor(shapeIndex / 3) * 65;
      const w = widthM ? Math.max(40, parseFloat(widthM[1])) : 130;
      const h = heightM ? Math.max(28, parseFloat(heightM[1])) : 44;

      // Trích xuất chữ nhãn bên trong shape (v:textbox hoặc w:txbxContent)
      let labelText = '';
      const subNodes = el.getElementsByTagName('*');
      const parts: string[] = [];
      for (let t = 0; t < subNodes.length; t++) {
        if (getLocalTagName(subNodes[t]) === 't') {
          parts.push(subNodes[t].textContent || '');
        }
      }
      labelText = parts.join('').trim();

      const kind: ExtractedShapePrimitive['kind'] =
        tag === 'line'
          ? 'arrow'
          : tag === 'oval'
          ? 'oval'
          : tag === 'roundrect'
          ? 'roundrect'
          : 'rect';

      if (labelText || tag === 'line' || hasGroupContainer) {
        primitives.push({
          kind,
          x,
          y,
          w,
          h,
          text: labelText,
        });
        shapeIndex++;
      }
    }
  }

  // Chỉ gộp thành ảnh sơ đồ phẳng nếu có nhóm sơ đồ (v:group / wpg:wgp) hoặc có từ 2 mảnh shape rời rạc trở lên
  if (primitives.length >= 2 || (hasGroupContainer && primitives.length >= 1)) {
    const flatPngUrl = renderGroupedShapesToFlatPngDataUrl(primitives);
    if (flatPngUrl) {
      return {
        id: `grouped-diagram-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        dataUrl: flatPngUrl,
        fileName: 'so_do_gop_auto_healed.png',
        widthTwips: 4200,
        heightTwips: 2400,
        aspectRatio: 4200 / 2400,
        dpi: 300,
      };
    }
  }

  return null;
}

/**
 * ENGINE 1.2: Sửa ký hiệu Sinh học kiểu gen phân số bị gõ bằng gạch chân (Underline) trên tử số:
 * Ví dụ: Run 1 có text="AB" (isUnderline=true) + Run 2 có text="/ab" hoặc "\nab" -> đóng gói thành $\frac{AB}{ab}$
 * và xóa cờ isUnderline trên tử số để không bị nhận nhầm là gạch chân đáp án!
 */
function healUnderlinedBiologyGenotypeRuns(runs: ParsedRun[]): ParsedRun[] {
  if (!runs || runs.length === 0) return runs;
  const result = runs.map((r) => ({ ...r }));

  const genotypeAllelePattern = /^(?:AB|Ab|aB|ab|DE|De|dE|de|ABD|ABd|AbD|Abd|aBD|aBd|abD|abd)$/;

  for (let i = 0; i < result.length; i++) {
    const curr = result[i];
    const trimmedCurr = curr.text.trim();

    // Trường hợp 1: Trong cùng 1 run gạch chân chứa kiểu gen dạng "AB/ab" hoặc "Ab/aB"
    if (
      curr.isUnderline &&
      /^(?:AB|Ab|aB|ab)\/(?:AB|Ab|aB|ab)$/.test(trimmedCurr)
    ) {
      const [num, den] = trimmedCurr.split('/');
      result[i] = {
        ...curr,
        text: ` $\\frac{${num}}{${den}}$ `,
        isUnderline: false,
        hasFormula: true,
      };
      continue;
    }

    // Trường hợp 2: Run hiện tại gạch chân tử số "<u>AB</u>" và run kế tiếp bắt đầu bằng "/ab" hoặc "ab"
    if (
      curr.isUnderline &&
      genotypeAllelePattern.test(trimmedCurr) &&
      i + 1 < result.length
    ) {
      const nextRun = result[i + 1];
      const denomMatch = nextRun.text.match(
        /^\s*(?:\/|\n)\s*(AB|Ab|aB|ab|DE|De|dE|de|ABD|ABd|AbD|Abd|aBD|aBd|abD|abd)\b(.*)$/
      );
      if (denomMatch && denomMatch[1].length === trimmedCurr.length) {
        const denom = denomMatch[1];
        const remainder = denomMatch[2] || '';
        result[i] = {
          ...curr,
          text: ` $\\frac{${trimmedCurr}}{${denom}}$ `,
          isUnderline: false,
          hasFormula: true,
        };
        result[i + 1] = {
          ...nextRun,
          text: remainder,
        };
      }
    }
  }

  return result;
}

/**
 * Cắt một danh sách runs theo khoảng ký tự [sliceStart, sliceEnd)
 * Giúp giữ nguyên 100% thuộc tính gạch chân (isUnderline), tô đỏ (isRed) và hình ảnh (images) khi tách đoạn văn dính chùm
 */
function sliceRunsByCharRange(
  runs: ParsedRun[],
  sliceStart: number,
  sliceEnd: number
): ParsedRun[] {
  const sliced: ParsedRun[] = [];
  let cursor = 0;

  for (const run of runs) {
    const rStart = cursor;
    const rEnd = cursor + run.text.length;
    cursor = rEnd;

    // Nếu run chỉ chứa hình ảnh (text rỗng), gán vào đoạn con có chứa vị trí con trỏ rStart
    if (run.text.length === 0 && run.images && run.images.length > 0) {
      if (rStart >= sliceStart && (rStart < sliceEnd || (rStart === sliceEnd && sliceStart === 0))) {
        sliced.push({ ...run });
      }
      continue;
    }

    if (rEnd <= sliceStart || rStart >= sliceEnd) {
      continue;
    }

    const subStart = Math.max(0, sliceStart - rStart);
    const subEnd = Math.min(run.text.length, sliceEnd - rStart);
    const subText = run.text.slice(subStart, subEnd);

    if (subText.length > 0 || (run.images && run.images.length > 0 && subStart === 0)) {
      sliced.push({
        ...run,
        text: subText,
        images: subStart === 0 ? run.images : undefined,
      });
    }
  }

  return sliced;
}

/**
 * Chuẩn hóa văn bản tiếng Việt từ Word (Hỗ trợ Unicode Tổ hợp NFD -> NFC, bảng mã VNI / TCVN3 phổ biến ở tiêu đề Câu/Phần, và khoảng trắng đặc biệt)
 */
export function normalizeVietnameseExamText(raw: string): string {
  if (!raw) return '';
  let text = sanitizeSpecialCharsToUtf8(raw)
    .normalize('NFC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, ' ');

  // Chuyển đổi các từ khóa đầu mục thường bị gõ bằng bảng mã VNI hoặc TCVN3 sang Unicode chuẩn
  text = text
    .replace(/\b(?:Caâu|CAÂU|C©u|C¢u)\b/g, 'Câu')
    .replace(/\b(?:Baøi|BAØI|Bµi)\b/g, 'Bài')
    .replace(/\b(?:PHAÀN|Phaàn|PHÇN|PhÇn)\b/g, 'PHẦN')
    .replace(/\b(?:TÖÏ\s*LUAÄN|Töï\s*luaän|Tù\s*luËn|TỰ\s*LUẬN)\b/gi, 'TỰ LUẬN')
    .replace(/\b(?:Ñaùp\s*aùn|§¸p\s*¸n)\b/gi, 'Đáp án');

  return text;
}

interface DocxStyleInfo {
  numId?: string;
  ilvl?: string;
  isUnderline?: boolean;
  isRed?: boolean;
  isBold?: boolean;
}

interface DocxNumberingLevel {
  numFmt: string;
  lvlText: string;
  start: number;
  isUnderline: boolean;
  isRed: boolean;
}

interface DocxNumberingContext {
  stylesMap: Map<string, DocxStyleInfo>;
  numToAbstractMap: Map<string, string>;
  abstractLevelsMap: Map<string, Map<string, DocxNumberingLevel>>;
  // w:num/w:lvlOverride/w:startOverride: số bắt đầu riêng của từng danh sách
  numStartOverrideMap: Map<string, number>;
}

function getLocalTagName(el: Element): string {
  return (el.localName || el.tagName.split(':').pop() || '').toLowerCase();
}

function getXmlAttr(el: Element, localName: string): string {
  return (
    el.getAttribute(`w:${localName}`) ??
    el.getAttribute(`r:${localName}`) ??
    el.getAttribute(localName) ??
    ''
  );
}

/**
 * Đọc cấu hình đánh số tự động từ word/styles.xml và word/numbering.xml
 * Giúp nhận diện 100% trường hợp giáo viên dùng Numbering / Multilevel List cho "Câu 1.", "A. B. C. D.", hoặc "a) b) c) d)"
 */
async function loadDocxNumberingContext(zip: JSZip): Promise<DocxNumberingContext> {
  const stylesMap = new Map<string, DocxStyleInfo>();
  const numToAbstractMap = new Map<string, string>();
  const abstractLevelsMap = new Map<string, Map<string, DocxNumberingLevel>>();
  const numStartOverrideMap = new Map<string, number>();
  const styleBasedOnMap = new Map<string, string>();
  const parser = new DOMParser();

  try {
    const stylesFile = zip.file('word/styles.xml');
    if (stylesFile) {
      const stylesXml = (await stylesFile.async('string')).replace(
        /[\x00-\x08\x0B\x0C\x0E-\x1F]/g,
        ''
      );
      const doc = parser.parseFromString(stylesXml, 'application/xml');
      const allEls = doc.getElementsByTagName('*');
      for (let i = 0; i < allEls.length; i++) {
        const el = allEls[i];
        if (getLocalTagName(el) !== 'style') continue;
        const styleId = getXmlAttr(el, 'styleId');
        if (!styleId) continue;

        let numId: string | undefined;
        let ilvl: string | undefined;
        let rPrNode: Element | null = null;

        const children = el.getElementsByTagName('*');
        for (let j = 0; j < children.length; j++) {
          const ch = children[j];
          const tName = getLocalTagName(ch);
          if (tName === 'basedon') {
            const baseId = getXmlAttr(ch, 'val');
            if (baseId) styleBasedOnMap.set(styleId, baseId);
          } else if (tName === 'numid') {
            numId = getXmlAttr(ch, 'val');
          } else if (tName === 'ilvl') {
            ilvl = getXmlAttr(ch, 'val');
          } else if (tName === 'rpr' && !rPrNode) {
            rPrNode = ch;
          }
        }

        const rProps = inspectRunProperties(rPrNode);
        stylesMap.set(styleId, {
          numId,
          ilvl,
          isUnderline: rProps.isUnderline,
          isRed: rProps.isRed,
          isBold: rProps.isBold,
        });
      }
    }
  } catch {
    // Bỏ qua nếu styles.xml lỗi
  }

  try {
    const numFile = zip.file('word/numbering.xml');
    if (numFile) {
      const numXml = (await numFile.async('string')).replace(
        /[\x00-\x08\x0B\x0C\x0E-\x1F]/g,
        ''
      );
      const doc = parser.parseFromString(numXml, 'application/xml');
      const allEls = doc.getElementsByTagName('*');

      for (let i = 0; i < allEls.length; i++) {
        const el = allEls[i];
        const tag = getLocalTagName(el);

        if (tag === 'abstractnum') {
          const absId = getXmlAttr(el, 'abstractNumId');
          if (!absId) continue;
          const lvlMap = new Map<string, DocxNumberingLevel>();

          for (let j = 0; j < el.childNodes.length; j++) {
            const child = el.childNodes[j] as Element;
            if (!child.tagName || getLocalTagName(child) !== 'lvl') continue;
            const ilvl = getXmlAttr(child, 'ilvl') || '0';
            let numFmt = 'decimal';
            let lvlText = '%1.';
            let start = 1;
            let lvlRPr: Element | null = null;

            const subEls = child.getElementsByTagName('*');
            for (let k = 0; k < subEls.length; k++) {
              const sEl = subEls[k];
              const sTag = getLocalTagName(sEl);
              if (sTag === 'numfmt') {
                numFmt = getXmlAttr(sEl, 'val') || 'decimal';
              } else if (sTag === 'lvltext') {
                lvlText = getXmlAttr(sEl, 'val') || '%1.';
              } else if (sTag === 'start') {
                const parsed = parseInt(getXmlAttr(sEl, 'val') || '1', 10);
                if (!isNaN(parsed)) start = parsed;
              } else if (sTag === 'rpr' && !lvlRPr) {
                lvlRPr = sEl;
              }
            }

            const rProps = inspectRunProperties(lvlRPr);
            lvlMap.set(ilvl, {
              numFmt,
              lvlText,
              start,
              isUnderline: rProps.isUnderline,
              isRed: rProps.isRed,
            });
          }

          abstractLevelsMap.set(absId, lvlMap);
        } else if (tag === 'num') {
          const numId = getXmlAttr(el, 'numId');
          if (!numId) continue;
          const subEls = el.getElementsByTagName('*');
          for (let j = 0; j < subEls.length; j++) {
            const sTag = getLocalTagName(subEls[j]);
            if (sTag === 'abstractnumid') {
              const absId = getXmlAttr(subEls[j], 'val');
              if (absId) numToAbstractMap.set(numId, absId);
            } else if (sTag === 'startoverride') {
              const startVal = parseInt(getXmlAttr(subEls[j], 'val') || '', 10);
              if (!isNaN(startVal)) numStartOverrideMap.set(numId, startVal);
            }
          }
        }
      }
    }
  } catch {
    // Bỏ qua nếu numbering.xml lỗi
  }

  // Style danh sách kế thừa numPr qua basedOn (vd style tự tạo dựa trên
  // "List Number"): style con không có numId riêng thì lấy của style cha.
  for (const [styleId, info] of stylesMap) {
    if (info.numId) continue;
    let baseId = styleBasedOnMap.get(styleId);
    const seen = new Set<string>([styleId]);
    while (baseId && !seen.has(baseId)) {
      seen.add(baseId);
      const baseInfo = stylesMap.get(baseId);
      if (baseInfo?.numId) {
        info.numId = baseInfo.numId;
        info.ilvl = info.ilvl || baseInfo.ilvl;
        break;
      }
      baseId = styleBasedOnMap.get(baseId);
    }
  }

  return { stylesMap, numToAbstractMap, abstractLevelsMap, numStartOverrideMap };
}

/**
 * Tách một đoạn văn bị dính chùm nhiều câu hỏi (VD: dùng Shift+Enter <w:br/> hoặc viết liền "...D. Đáp án. Câu 2. ...")
 * thành các đoạn văn độc lập mà KHÔNG làm mất hình ảnh đính kèm
 */
function splitClumpedParagraphIntoLogicalParagraphs(
  para: ParsedParagraph
): ParsedParagraph[] {
  const rawJoined = para.runs.map((r) => r.text).join('');
  if (!rawJoined.trim()) return [para];

  // Chỉ tách giữa dòng khi thực sự là tiêu đề "PHẦN I/II/III/IV", "TỰ LUẬN" độc lập hoặc "Câu 1." / "Bài 1."
  // (Tuyệt đối KHÔNG tách giữa "PHẦN III." và "Tự luận" khi chúng nằm trên cùng 1 tiêu đề "PHẦN III. Tự luận",
  // và TUYỆT ĐỐI KHÔNG tách bên trong các câu dẫn hướng dẫn làm bài: "từ câu 1 đến câu 12", "đến câu 4", "trình bày lời giải chi tiết từ câu 1 đến câu 3"...)
  const splitRegex =
    /(?:\n+|(?<=[.?!;:\t\s)"'”’\]])(?<!(?:[tT]ừ|[đĐ]ến|[ởỞ]|[nN]hư|[tT]heo|[tT]rả\s+lời\s+từ|[lL]àm\s+bài\s+từ|[tT]rình\s+bày\s+từ|[tT]iết\s+từ)\s+)(?<!(?:PHẦN|Phần|phần)\s*(?:IV|III|II|I|4|3|2|1|[A-D])?\s*[.:\-–—)]*\s*)(?=(?:(?:PHẦN|Phần)\s+(?:IV|III|II|I|4|3|2|1)\b|(?:\b(?:[A-ZIVX]+|\d+)\s*[.:\-–—]\s*)?(?:TỰ\s*LUẬN|Tự\s*luận|TU\s*LUAN)\b|(?:[*#]\s*)?(?:Câu|CÂU|Bài|BÀI|Question|QUESTION)(?:\s+hỏi|\s+số|\s+tập)?\s*\d+\b\s*(?:[.:\-–—)]+|\s*(?:\([^)]{1,30}\)|\[[^\]]{1,30}\])|\t+|\s{2,}))))/g;

  const splitIndices: number[] = [0];
  let match: RegExpExecArray | null;
  while ((match = splitRegex.exec(rawJoined)) !== null) {
    const idx = match.index + match[0].length;
    if (idx > 0 && idx < rawJoined.length && !splitIndices.includes(idx)) {
      splitIndices.push(idx);
    }
    if (match.index === splitRegex.lastIndex) {
      splitRegex.lastIndex++;
    }
  }

  if (splitIndices.length <= 1) {
    return [para];
  }

  splitIndices.push(rawJoined.length);
  const subParagraphs: ParsedParagraph[] = [];
  let assignedAutoNumber = false;
  const assignedImageUrls = new Set<string>();

  for (let i = 0; i < splitIndices.length - 1; i++) {
    const s = splitIndices[i];
    const e = splitIndices[i + 1];
    const subRuns = sliceRunsByCharRange(para.runs, s, e);
    const subText = normalizeVietnameseExamText(subRuns.map((r) => r.text).join('')).trim();
    const runImgs = subRuns.flatMap((r) => r.images || []);
    for (const ri of runImgs) {
      assignedImageUrls.add(ri.dataUrl);
    }

    if (!subText && runImgs.length === 0 && (subParagraphs.length > 0 || para.images.length === 0)) {
      continue;
    }

    const isFirstValid = !assignedAutoNumber;
    assignedAutoNumber = true;

    subParagraphs.push({
      fullText: subText,
      runs: subRuns,
      hasUnderline: subRuns.some((r) => r.isUnderline && r.text.trim().length > 0),
      hasRed: subRuns.some((r) => r.isRed && r.text.trim().length > 0),
      hasFormula: para.hasFormula,
      isAutoNumbered: isFirstValid ? para.isAutoNumbered : false,
      images: runImgs,
      rawFormulaXml: isFirstValid ? para.rawFormulaXml : undefined,
      formulaLatex: isFirstValid ? para.formulaLatex : undefined,
    });
  }

  // Nếu còn ảnh cấp đoạn văn (para.images) chưa nằm trong run cụ thể nào, ưu tiên gắn vào đoạn con chứa "Câu X" (không gắn vào dòng tiêu đề PHẦN I/II/III/Tự luận để tránh bị bỏ qua)
  const leftoverParaImages = para.images.filter((img) => !assignedImageUrls.has(img.dataUrl));
  if (leftoverParaImages.length > 0 && subParagraphs.length > 0) {
    const targetSub =
      subParagraphs.find((sp) =>
        /^(?:[*#•+\-–—\s])*(?:Câu|Bài|Question)\s*\d+/i.test(sp.fullText.trim())
      ) ||
      subParagraphs.find(
        (sp) =>
          !/^(?:(?:[IVX]+|\d+)\s*[.:\-–—)]\s*)?PHẦN\s+(?:IV|III|II|I|4|3|2|1)\b/i.test(
            sp.fullText.trim()
          ) && !/\b(?:tự\s*luận|tu\s*luan)\b/i.test(sp.fullText.trim())
      ) ||
      subParagraphs[subParagraphs.length - 1];
    targetSub.images = [...targetSub.images, ...leftoverParaImages];
  }

  return subParagraphs.length > 0 ? subParagraphs : [para];
}

function decodeXmlEntities(str: string): string {
  if (!str) return '';
  return str
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(parseInt(dec, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/**
 * Bộ bóc tách XML bằng Regex thuần (Pure-Regex XML Fallback):
 * Miễn nhiễm 100% với lỗi <parsererror> của DOMParser khi file Word có namespace lạ (WPS Office, PDF2Word, McMIX...)
 * Vẫn giữ nguyên nhận diện gạch chân (<w:u>), tô màu đỏ (<w:color>) VÀ trích xuất toàn bộ hình ảnh từ mediaMap!
 */
function escapeXmlTextContent(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Chuyển 1 khối XML OMML thô (dạng chuỗi) sang LaTeX bằng cách bọc vào một
 * tài liệu XML tối thiểu có khai báo namespace đầy đủ rồi dùng lại ommlToLatex.
 * Dùng cho đường đọc dự phòng bằng Regex, nơi không có cây DOM của cả văn bản.
 */
function convertOmmlFragmentToLatex(ommlBlockXml: string): string {
  try {
    const prefixes = new Set<string>();
    const prefixRe = /<([A-Za-z_][\w.-]*):[A-Za-z_]/g;
    let pm: RegExpExecArray | null;
    while ((pm = prefixRe.exec(ommlBlockXml)) !== null) {
      prefixes.add(pm[1]);
    }
    const decls = [...prefixes]
      .map((p) =>
        p === 'm'
          ? 'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"'
          : p === 'w'
          ? 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
          : `xmlns:${p}="urn:edumix-frag:${p}"`
      )
      .join(' ');
    const fragDoc = new DOMParser().parseFromString(
      `<edumixfrag ${decls}>${ommlBlockXml}</edumixfrag>`,
      'application/xml'
    );
    if (fragDoc.getElementsByTagName('parsererror').length > 0) return '';
    const all = fragDoc.getElementsByTagName('*');
    for (let i = 0; i < all.length; i++) {
      const ln = (
        all[i].localName ||
        all[i].tagName.split(':').pop() ||
        ''
      ).toLowerCase();
      if (ln === 'omath') return ommlToLatexWithFallback(all[i]);
    }
    return '';
  } catch {
    return '';
  }
}

/**
 * BIẾN mọi khối <m:oMath> trong XML thô thành một run văn bản tổng hợp chứa
 * chuỗi LaTeX "$...$" (hoặc dấu [MẤT CÔNG THỨC] nếu khối rỗng) NGAY TẠI VỊ TRÍ
 * của nó trong đoạn văn. Trước đây đường đọc dự phòng bằng Regex chỉ thu thập
 * <w:t> bên trong <w:r> nên TOÀN BỘ công thức OMML (vốn là thẻ anh em của run)
 * bị rơi mất không dấu vết, tạo ra các câu bị "đục lỗ".
 */
function convertOmmlBlocksToSyntheticRunsInXml(xmlString: string): string {
  // Gỡ wrapper <m:oMathPara> (chỉ là khối bọc hiển thị) để xử lý thống nhất theo từng <m:oMath>
  const unwrapped = xmlString.replace(/<\/?(?:\w+:)?oMathPara\b[^>]*>/gi, '');
  return unwrapped.replace(
    /<(?:\w+:)?oMath\b[^>]*>([\s\S]*?)<\/(?:\w+:)?oMath\s*>/gi,
    (fullBlock: string) => {
      const latex = convertOmmlFragmentToLatex(fullBlock);
      if (!latex) {
        recordHollowGapWarning('khối OMML không đọc được ở đường đọc dự phòng (Regex)');
      }
      const inner = latex ? ` $${latex}$ ` : ` ${LOST_FORMULA_MARKER} `;
      return `<w:r><w:t xml:space="preserve">${escapeXmlTextContent(inner)}</w:t></w:r>`;
    }
  );
}

export function extractParagraphsFromDocxXmlRegex(
  xmlString: string,
  mediaMap?: Map<string, { dataUrl: string; fileName: string }>
): ParsedParagraph[] {
  // Chuyển OMML -> run tổng hợp TRƯỚC mọi bước trích xuất để công thức không bị rơi
  const mathConvertedXml = convertOmmlBlocksToSyntheticRunsInXml(xmlString);
  // Loại bỏ các thẻ tự đóng <w:p .../>, <w:r .../>, <w:t .../> trước để tránh Regex nuốt nhầm thẻ kế tiếp
  const withoutSelfClosingPRT = mathConvertedXml
    .replace(/^\uFEFF/, '')
    .replace(/<(?:\w+:)?(?:p|r|t)(?:\s[^>]*)?\/>/gi, '');

  const paragraphs: ParsedParagraph[] = [];
  const pRegex = /<(?:\w+:)?p(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?p>/gi;

  let pMatch: RegExpExecArray | null;
  while ((pMatch = pRegex.exec(withoutSelfClosingPRT)) !== null) {
    const pInnerRaw = pMatch[1];
    const isAutoNumbered = /<(?:\w+:)?numPr\b/i.test(pInnerRaw);

    // Trích xuất hình ảnh trong đoạn văn bằng Regex (hỗ trợ cả Choice và Fallback)
    const paraImages: ExamImageAttachment[] = [];
    if (mediaMap && mediaMap.size > 0) {
      const seenRIds = new Set<string>();
      const seenUrls = new Set<string>();
      const rIdRegex = /\b(?:r:embed|r:id|o:relid|r:link|embed)\s*=\s*["']([^"']+)["']/gi;
      let rm: RegExpExecArray | null;
      while ((rm = rIdRegex.exec(pInnerRaw)) !== null) {
        const rId = rm[1].trim();
        if (rId && mediaMap.has(rId) && !seenRIds.has(rId)) {
          const media = mediaMap.get(rId)!;
          if (!seenUrls.has(media.dataUrl)) {
            seenRIds.add(rId);
            seenUrls.add(media.dataUrl);
            paraImages.push({
              id: `img-rx-${rId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              dataUrl: media.dataUrl,
              fileName: media.fileName,
            });
          }
        }
      }
    }

    // Khi đọc text runs, loại bỏ <mc:Fallback> để không bị lặp chữ
    const pInner = pInnerRaw.replace(
      /<(?:\w+:)?Fallback\b[^>]*>[\s\S]*?<\/(?:\w+:)?Fallback>/gi,
      ''
    );

    let paraUnderline = false;
    let paraRed = false;
    const pPrMatch = pInner.match(/<(?:\w+:)?pPr\b[^>]*>([\s\S]*?)<\/(?:\w+:)?pPr>/i);
    if (pPrMatch) {
      const pRPrMatch = pPrMatch[1].match(/<(?:\w+:)?rPr\b[^>]*>([\s\S]*?)<\/(?:\w+:)?rPr>/i);
      if (pRPrMatch) {
        paraUnderline = /<(?:\w+:)?u\b(?![^>]*\bval\s*=\s*["'](?:none|false|0)["'])/i.test(pRPrMatch[1]);
        paraRed = /<(?:\w+:)?color\b[^>]*\bval\s*=\s*["']#?(?:FF0000|C00000|ED1C24|EE0000|CC0000|RED|[C-F][0-9A-F][0-3][0-9A-F][0-3][0-9A-F])["']/i.test(
          pRPrMatch[1]
        );
      }
    }

    const runs: ParsedRun[] = [];
    const rRegex = /<(?:\w+:)?r(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?r>/gi;
    let rMatch: RegExpExecArray | null;

    while ((rMatch = rRegex.exec(pInner)) !== null) {
      const rInner = rMatch[1];
      const rPrMatch = rInner.match(/<(?:\w+:)?rPr\b[^>]*>([\s\S]*?)<\/(?:\w+:)?rPr>/i);
      const rPrContent = rPrMatch ? rPrMatch[1] : '';

      const isUnderline =
        paraUnderline ||
        /<(?:\w+:)?u\b(?![^>]*\bval\s*=\s*["'](?:none|false|0)["'])/i.test(rPrContent);
      const isRed =
        paraRed ||
        /<(?:\w+:)?color\b[^>]*\bval\s*=\s*["']#?(?:FF0000|C00000|ED1C24|EE0000|CC0000|RED|[C-F][0-9A-F][0-3][0-9A-F][0-3][0-9A-F])["']/i.test(
          rPrContent
        );
      const isBold = /<(?:\w+:)?b\b(?![^>]*\bval\s*=\s*["'](?:false|0)["'])/i.test(rPrContent);
      const vertAlignMatch = rPrContent.match(
        /<(?:\w+:)?vertAlign\b[^>]*\bval\s*=\s*["'](subscript|superscript)["']/i
      );
      const vertAlign = vertAlignMatch
        ? (vertAlignMatch[1].toLowerCase() as 'subscript' | 'superscript')
        : undefined;

      let runText = '';
      const tokenRegex =
        /<(?:\w+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?t>|<(?:\w+:)?(tab|br|cr|noBreakHyphen)\b[^>]*\/?>|<(?:\w+:)?sym\b([^>]*)\/?>/gi;
      let tMatch: RegExpExecArray | null;
      while ((tMatch = tokenRegex.exec(rInner)) !== null) {
        if (tMatch[1] !== undefined) {
          runText += normalizeVietnameseExamText(decodeXmlEntities(tMatch[1]));
        } else if (tMatch[2]) {
          const kind = tMatch[2].toLowerCase();
          if (kind === 'tab') runText += '\t';
          else if (kind === 'br' || kind === 'cr') runText += '\n';
          else if (kind === 'nobreakhyphen') runText += '-';
        } else if (tMatch[3] !== undefined) {
          const symAttrs = tMatch[3];
          const fontMatch = symAttrs.match(/(?:\w+:)?font="([^"]+)"/i);
          const charMatch = symAttrs.match(/(?:\w+:)?char="([^"]+)"/i);
          const decodedSym = decodeWordSymChar(
            fontMatch ? fontMatch[1] : 'Symbol',
            charMatch ? charMatch[1] : ''
          );
          if (decodedSym) runText += decodedSym;
        }
      }

      if (runText) {
        const formattedText =
          vertAlign === 'subscript' && runText.trim()
            ? `_{${runText.trim()}}`
            : vertAlign === 'superscript' && runText.trim()
            ? `^{${runText.trim()}}`
            : runText;
        runs.push({
          text: formattedText,
          isUnderline,
          isRed,
          isBold,
          vertAlign,
          hasFormula: Boolean(vertAlign),
        });
      }
    }

    const markedRuns = injectFormattingMarkersIntoRuns(runs);
    const fullText = normalizeVietnameseExamText(markedRuns.map((r) => r.text).join('')).trim();
    if (fullText || paraImages.length > 0) {
      const rawPara: ParsedParagraph = {
        fullText,
        runs: markedRuns,
        hasUnderline: markedRuns.some((r) => r.isUnderline && r.text.trim().length > 0),
        hasRed: markedRuns.some((r) => r.isRed && r.text.trim().length > 0),
        hasFormula: markedRuns.some((r) => /\$[^$]+\$/.test(r.text)),
        isAutoNumbered,
        images: paraImages,
      };
      paragraphs.push(...splitClumpedParagraphIntoLogicalParagraphs(rawPara));
    }
  }

  return mergeStandaloneTableHeadersAndOptions(paragraphs);
}

/**
 * Nhận diện câu dẫn / câu chỉ dẫn làm bài của đề thi (Bộ GD&ĐT & cấu trúc đề 2025):
 * - "Thí sinh trả lời từ câu 1 đến câu 12. Mỗi câu hỏi thí sinh chỉ chọn một phương án."
 * - "Thí sinh trả lời từ câu 1 đến câu 4. Trong mỗi ý a), b), c), d) ở mỗi câu, thí sinh chọn đúng hoặc sai."
 * - "Thí sinh trả lời từ câu 1 đến câu 4." / "Thí sinh trả lời từ câu 1 đến câu 6."
 * - "Thí sinh trình bày lời giải chi tiết từ câu 1 đến câu 3."
 * - "Từ câu 1 đến câu 12..." / "Mỗi câu hỏi thí sinh chỉ chọn một phương án."
 * Tuyệt đối không bao giờ nhận nhầm các câu dẫn này là câu hỏi của đề thi!
 */
export function isExamInstructionLine(rawText: string): boolean {
  if (!rawText) return false;
  let clean = rawText
    .trim()
    .replace(/^(?:[*#•+\-–—\s]|\[(?:NB|TH|VD|VDC|[^\]]{1,15})\]|\((?:NB|TH|VD|VDC|[^)]{1,15})\))*/, '')
    .trim();
  clean = clean.replace(
    /^(?:(?:Câu(?:\s+hỏi|\s+số)?|Bài(?:\s+tập)?|Question|Cau)\s*\d+|\d{1,3})\s*[.:\-–—)]+\s*/i,
    ''
  ).trim();
  clean = clean.replace(/^(?:(?:[IVX]+|\d+|[A-D])\s*[.:\-–—)]\s*)?(?:PHẦN\s*(?:IV|III|II|I|4|3|2|1|[A-D])\b.*?[.:\-–—]*|(?:TỰ\s*LUẬN|TU\s*LUAN)\b.*?[.:\-–—]*)/i, '').trim();
  clean = clean.replace(/^[([]+|[)\]]+$/g, '').trim();

  if (!clean) return false;

  // BỔ SUNG THEO CHUẨN BỘ CẮT ĐỀ TROCHOI (20/11/2026):
  // Mọi dòng chứa cụm "từ câu N đến câu N" đều là câu dẫn/hướng dẫn của phần,
  // bất kể chủ ngữ hay cách mở đầu ("Thí sinh...", "Học sinh...", "Đọc đoạn
  // thông tin sau và trả lời các câu hỏi từ câu..."), miễn dòng không quá dài
  // và không kết thúc bằng dấu "?" (câu hỏi thật thường kết thúc bằng "?").
  if (
    clean.length <= 320 &&
    !/\?\s*$/.test(clean) &&
    /từ\s+câu\s+\d+\s+đến\s+câu\s+\d+/i.test(clean)
  ) {
    return true;
  }
  // Mảnh tiêu đề phần bị tách dòng ("Câu trắc nghiệm nhiều phương án lựa
  // chọn...", không có số câu) — không bao giờ là thân câu hỏi.
  if (/^câu\s+trắc\s+nghiệm\b/i.test(clean)) return true;

  return (
    /^(?:(?:Thí\s+sinh|Học\s+sinh)\s+)?(?:trả\s+lời|làm\s+bài|hoàn\s+thành|trình\s+bày(?:\s+lời\s+giải)?(?:\s+chi\s+tiết)?)\s+từ\s+(?:câu|bài)\s*\d+/i.test(clean) ||
    /thí\s+sinh\s+trình\s+bày\s+lời\s+giải(?:\s+chi\s+tiết)?/i.test(clean) ||
    /^(?:Từ|từ)\s+(?:câu|bài)\s*\d+\s+(?:đến|–|-)\s*(?:câu|bài)?\s*\d+/i.test(clean) ||
    /^(?:Mỗi\s+câu\s+hỏi\s+)?(?:(?:thí\s+sinh|học\s+sinh)\s+)?chỉ\s+chọn\s+một\s+phương\s+án/i.test(clean) ||
    /^(?:Trong\s+mỗi\s+ý\s+)?a[).:\-\s]*,?\s*b[).:\-\s]*,?\s*c[).:\-\s]*,?\s*d[).:\-\s]*(?:ở\s+mỗi\s+câu)?,\s*(?:thí\s+sinh\s+)?chọn\s+đúng\s+hoặc\s+sai/i.test(clean) ||
    /(?:thí\s+sinh\s+)?chọn\s+đúng\s+hoặc\s+sai/i.test(clean) ||
    /thí\s+sinh\s+(?:viết|điền|ghi)\s+(?:câu\s+trả\s+lời|đáp\s+số|kết\s+quả)/i.test(clean) ||
    /thí\s+sinh\s+không\s+được\s+sử\s+dụng\s+tài\s+liệu/i.test(clean) ||
    /cán\s+bộ\s+coi\s+thi\s+không\s+giải\s+thích/i.test(clean)
  );
}

export function stripLeadingExamInstructionFromStem(stemText: string): string {
  if (!stemText) return stemText;
  let text = stemText.trim();
  const leadingInstructionRegex =
    /^(?:[*#•+\-–—\s]|\[[^\]]{1,15}\]|\([^)\d]{1,15}\))*(?:(?:Thí\s+sinh\s+)?(?:trả\s+lời|làm\s+bài|trình\s+bày(?:\s+lời\s+giải)?(?:\s+chi\s+tiết)?|hoàn\s+thành)\s+từ\s+(?:câu|bài)\s*\d+\s+đến\s+(?:câu|bài)\s*\d+[.:\-–—\s]*|từ\s+(?:câu|bài)\s*\d+\s+đến\s+(?:câu|bài)\s*\d+[.:\-–—\s]*|(?:Mỗi\s+câu\s+hỏi\s+)?thí\s+sinh\s+chỉ\s+chọn\s+một\s+phương\s+án[.:\-–—\s]*|(?:Trong\s+mỗi\s+ý\s+)?a[).:\-\s]*,?\s*b[).:\-\s]*,?\s*c[).:\-\s]*,?\s*d[).:\-\s]*(?:ở\s+mỗi\s+câu)?,\s*(?:thí\s+sinh\s+)?chọn\s+đúng\s+hoặc\s+sai[.:\-–—\s]*)+/i;

  const m = text.match(leadingInstructionRegex);
  if (m && m[0] && m[0].length < text.length) {
    const remainder = text.slice(m[0].length).trim();
    if (remainder.length > 5) {
      text = remainder;
    }
  }
  return text;
}

/**
 * Ghép các ô tiêu đề câu hỏi ("Câu 1", "Câu 1. (NB)") hoặc ô nhãn đáp án ("A.", "B.", "a)", "b)")
 * đứng riêng lẻ trong Bảng Word (Cột 1 là nhãn, Cột 2 là nội dung)
 */
function mergeStandaloneTableHeadersAndOptions(
  rawExtractedParagraphs: ParsedParagraph[]
): ParsedParagraph[] {
  const mergedResult: ParsedParagraph[] = [];
  for (let i = 0; i < rawExtractedParagraphs.length; i++) {
    const curr = rawExtractedParagraphs[i];
    const cleanCurr = curr.fullText.trim();

    const standaloneHeaderMatch = cleanCurr.match(
      /^(?:Câu(?:\s+hỏi|\s+số)?|Bài(?:\s+tập)?|Question)\s*(\d+|[IVX]+)\s*[.:\-–—)]*\s*(?:\([^)]{1,25}\)|\[[^\]]{1,25}\])?\s*[.:\-–—)]*$/i
    );
    if (
      standaloneHeaderMatch &&
      i + 1 < rawExtractedParagraphs.length &&
      !/^(?:PHẦN\s+(?:I|II|III|IV|1|2|3|4)|(?:Câu|Bài|Question)\s*\d+)/i.test(
        rawExtractedParagraphs[i + 1].fullText
      ) &&
      !isExamInstructionLine(rawExtractedParagraphs[i + 1].fullText)
    ) {
      const nextPara = rawExtractedParagraphs[i + 1];
      const prefixText = `${cleanCurr.replace(/[.:\-–—)]+$/, '')}. `;
      const combinedRuns: ParsedRun[] = [
        {
          text: prefixText,
          isUnderline: false,
          isRed: false,
          isBold: true,
          hasFormula: false,
        },
        ...nextPara.runs,
      ];
      mergedResult.push({
        ...nextPara,
        fullText: `${prefixText}${nextPara.fullText}`.trim(),
        runs: combinedRuns,
        images: [...curr.images, ...nextPara.images],
      });
      i++;
      continue;
    }

    // Ghép ô nhãn phương án đứng riêng lẻ trong bảng Word: Cột 1 là "A." / "*A." / "a)", Cột 2 là nội dung đáp án
    const standaloneOptMatch = cleanCurr.match(/^([*#]?\s*[A-Da-d])\s*([.:)\-–—])?$/);
    if (
      standaloneOptMatch &&
      i + 1 < rawExtractedParagraphs.length &&
      !/^(?:PHẦN\s+|(?:Câu|Bài|Question)\s*\d+|[*#]?\s*[A-Da-d]\s*[.:)\-–—])/i.test(
        rawExtractedParagraphs[i + 1].fullText.trim()
      )
    ) {
      const nextPara = rawExtractedParagraphs[i + 1];
      const rawLetter = standaloneOptMatch[1].trim();
      const rawSep =
        standaloneOptMatch[2] || (/[a-d]/.test(rawLetter.slice(-1)) ? ')' : '.');
      const isHighlighted = curr.hasUnderline || curr.hasRed || rawLetter.startsWith('*') || rawLetter.startsWith('#');
      const normalizedLetter = rawLetter.replace(/^[*#]\s*/, '');
      const prefixStr = `${isHighlighted ? '*' : ''}${normalizedLetter}${rawSep} `;

      const combinedRuns: ParsedRun[] = [
        {
          text: prefixStr,
          isUnderline: curr.hasUnderline || isHighlighted,
          isRed: curr.hasRed || isHighlighted,
          isBold: true,
          hasFormula: false,
        },
        ...nextPara.runs,
      ];
      mergedResult.push({
        ...nextPara,
        fullText: `${prefixStr}${nextPara.fullText}`.trim(),
        runs: combinedRuns,
        hasUnderline: isHighlighted || nextPara.hasUnderline,
        hasRed: isHighlighted || nextPara.hasRed,
        images: [...curr.images, ...nextPara.images],
      });
      i++;
      continue;
    }

    mergedResult.push(curr);
  }

  return mergedResult;
}

function tryExtractDataOrMatchingTable(tblEl: Element): ExamStemTable | null {
  const trNodes: Element[] = [];
  for (let i = 0; i < tblEl.childNodes.length; i++) {
    const ch = tblEl.childNodes[i] as Element;
    if (ch.tagName && getLocalTagName(ch) === 'tr') {
      trNodes.push(ch);
    }
  }
  if (trNodes.length < 2) return null;

  const rows: ExamTableCell[][] = [];
  let maxCols = 0;
  let allCellsCombinedText = '';
  let optionMarkerCellCount = 0;
  let hasImageOnlyCell = false;

  for (let rIdx = 0; rIdx < trNodes.length; rIdx++) {
    const tr = trNodes[rIdx];
    const rowCells: ExamTableCell[] = [];
    for (let cIdx = 0; cIdx < tr.childNodes.length; cIdx++) {
      const tc = tr.childNodes[cIdx] as Element;
      if (!tc.tagName || getLocalTagName(tc) !== 'tc') continue;

      // Không trích xuất bảng lồng bên trong bảng khác (tránh bảng khung đề thi)
      const subElements = tc.getElementsByTagName('*');
      let cellHasImageNode = false;
      for (let s = 0; s < subElements.length; s++) {
        const sTag = getLocalTagName(subElements[s]);
        if (sTag === 'tbl') return null;
        if (sTag === 'blip' || sTag === 'imagedata' || sTag === 'svgblip' || sTag === 'imglayer' || sTag === 'chart') {
          cellHasImageNode = true;
        }
      }

      let colSpan = 1;
      let vMergeContinue = false;
      let rowSpanStart = false;
      let align: 'left' | 'center' | 'right' | undefined;
      let isBold = false;

      for (let k = 0; k < subElements.length; k++) {
        const node = subElements[k];
        const tName = getLocalTagName(node);
        if (tName === 'gridspan') {
          const spanVal = parseInt(getXmlAttr(node, 'val') || '1', 10);
          if (spanVal > 1) colSpan = spanVal;
        } else if (tName === 'vmerge') {
          const vmVal = (getXmlAttr(node, 'val') || '').toLowerCase();
          if (vmVal === 'restart') rowSpanStart = true;
          else vMergeContinue = true;
        } else if (tName === 'jc' && !align) {
          const jcVal = (getXmlAttr(node, 'val') || '').toLowerCase();
          if (jcVal === 'center') align = 'center';
          else if (jcVal === 'right') align = 'right';
          else if (jcVal === 'left' || jcVal === 'both') align = 'left';
        } else if (tName === 'b') {
          const bVal = (getXmlAttr(node, 'val') || '').toLowerCase();
          if (!bVal || (bVal !== 'false' && bVal !== '0')) isBold = true;
        }
      }

      // Đọc văn bản và công thức OMML trong ô bảng
      const cellParts: string[] = [];
      const pList: Element[] = [];
      for (let pIdx = 0; pIdx < tc.childNodes.length; pIdx++) {
        const ch = tc.childNodes[pIdx] as Element;
        if (ch.tagName && getLocalTagName(ch) === 'p') {
          pList.push(ch);
        }
      }
      const targetParas = pList.length > 0 ? pList : [tc];
      for (const pNode of targetParas) {
        let pStr = '';
        const walkCellNode = (n: Node) => {
          if (n.nodeType === Node.ELEMENT_NODE) {
            const el = n as Element;
            const lTag = getLocalTagName(el);
            if (lTag === 'fallback') return;
            if (lTag === 't') {
              pStr += normalizeVietnameseExamText(el.textContent || '');
              return;
            }
            if (lTag === 'omath' || lTag === 'omathpara') {
              const ltx = ommlToLatexWithFallback(el);
              if (ltx) pStr += ` $${ltx}$ `;
              else pStr += ` ${LOST_FORMULA_MARKER} `;
              return;
            }
          }
          const childList = n.childNodes;
          if (!childList) return;
          for (let z = 0; z < childList.length; z++) {
            walkCellNode(childList[z]);
          }
        };
        walkCellNode(pNode);
        if (pStr.trim()) cellParts.push(pStr.trim());
      }

      const cellText = cellParts.join('\n').trim();
      if (cellHasImageNode && (!cellText || /^(?:Hình|Sơ\s+đồ|Đồ\s+thị)\s*\d*[.:)]?$/i.test(cellText))) {
        hasImageOnlyCell = true;
      }
      allCellsCombinedText += ' ' + cellText;

      if (/^[*#]?\s*[A-Da-d]\s*[.:)]\s+\S/.test(cellText) || /^[*#]?\s*[A-Da-d]\s*[.:)]?$/.test(cellText)) {
        optionMarkerCellCount++;
      }

      rowCells.push({
        text: cellText,
        align: align || (rIdx === 0 ? 'center' : 'left'),
        isHeader: rIdx === 0,
        isBold: isBold || rIdx === 0,
        colSpan: colSpan > 1 ? colSpan : undefined,
        rowSpan: rowSpanStart ? 2 : undefined,
        vMergeContinue: vMergeContinue || undefined,
      });
    }

    if (rowCells.length > maxCols) maxCols = rowCells.length;
    if (rowCells.length > 0) rows.push(rowCells);
  }

  if (maxCols < 2 || rows.length < 2) return null;

  // Nếu bảng có ô chuyên dùng để đặt Hình vẽ minh họa (Bảng chia 2 cột: 1 bên chữ câu hỏi, 1 bên hình ảnh, hoặc bảng dàn trang 2x2 hình vẽ)
  // -> Trả về null để các đoạn văn và hình ảnh trong bảng được bóc tách trực tiếp vào câu hỏi!
  if (hasImageOnlyCell) {
    return null;
  }

  // Loại trừ các bảng hành chính đầu trang, bảng chứa câu hỏi ("Câu 1."), bảng đáp án/hướng dẫn chấm/thang điểm hoặc bảng chia cột 4 đáp án A, B, C, D
  if (
    /(?:SỞ\s+GD|TRƯỜNG\s+THPT|TRƯỜNG\s+THCS|ĐỀ\s+CHÍNH\s+THỨC|ĐỀ\s+KIỂM\s+TRA|BẢNG\s+ĐÁP\s+ÁN|HƯỚNG\s+DẪN\s+CHẤM|THANG\s+ĐIỂM|BIỂU\s+ĐIỂM|ĐÁP\s+ÁN\s+CHÍNH\s+THỨC|LỜI\s+GIẢI\s+CHI\s+TIẾT|PHẦN\s+(?:I|II|III|IV)\b|(?:^|\s)(?:Câu|Bài|Question)\s*\d+\s*[.:)])/i.test(
      allCellsCombinedText
    )
  ) {
    return null;
  }

  const isMatchingColumns = /Cột\s+A|Cột\s+B|Cột\s+I|Cột\s+II/i.test(allCellsCombinedText);
  if (optionMarkerCellCount >= 2 && !isMatchingColumns) {
    return null;
  }

  return {
    id: `tbl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    isMatchingColumns,
    rows,
  };
}

/**
 * ENGINE 1.1a: THUẬT TOÁN XÁC ĐỊNH CHỦ QUYỀN KHÔNG GIAN CHO ẢNH TRÔI NỔI (SPATIAL OWNERSHIP HEURISTIC)
 * - Nếu ảnh đặt ở chế độ trôi nổi (wp:anchor, Floating) làm tọa độ bị lệch sang đầu câu hỏi tiếp theo,
 *   hoặc khối câu hỏi liền trước có từ khóa tham chiếu ảnh ("Hình bên", "Sơ đồ", "Đồ thị", "Phả hệ", "Mạch điện", "Bảng biến thiên")
 *   mà ảnh lại bị kéo lệch xuống dòng "Câu X" kế tiếp:
 *   -> Tự động thu hồi và khóa ảnh vào đúng khối nội dung của câu hỏi sở hữu nó; tuyệt đối không để ảnh rơi xuống câu sau!
 */
function healFloatingImagesSpatialOwnership(
  paragraphs: ParsedParagraph[]
): ParsedParagraph[] {
  if (paragraphs.length <= 1) return paragraphs;
  const result = paragraphs.map((p) => ({
    ...p,
    images: [...p.images],
  }));

  const isQuestionStartPara = (txt: string): boolean =>
    /^(?:[*#•+\-–—\s]|\[(?:NB|TH|VD|VDC|[^\]]{1,12})\]|\((?:NB|TH|VD|VDC|[^)]{1,12})\))*(?:Câu(?:\s+hỏi|\s+số)?|Bài(?:\s+tập)?|Question)\s*\d+/i.test(
      txt.trim()
    );

  const isPartSectionHeaderPara = (txt: string): boolean =>
    /^(?:(?:[IVX]+|\d+)\s*[.:\-–—)]\s*)?(?:PHẦN\s+(?:I|II|III|IV|1|2|3|4)\b|TỰ\s+LUẬN\b)/i.test(
      txt.trim().replace(/^[*#•\-–—\s]+/, '')
    );

  const referencesImageInText = (txt: string): boolean =>
    /(?:hình\s+bên|hình\s+vẽ|sơ\s+đồ|đồ\s+thị|phả\s+hệ|mạch\s+điện|như\s+hình|hình\s+\d|bảng\s+biến\s+thiên)/i.test(
      txt
    );

  for (let i = 1; i < result.length; i++) {
    const curr = result[i];
    if (curr.images.length === 0) continue;

    // Tìm đoạn văn có nội dung gần nhất phía trước
    let prevIdx = i - 1;
    while (prevIdx >= 0 && !result[prevIdx].fullText.trim() && result[prevIdx].images.length === 0) {
      prevIdx--;
    }
    if (prevIdx < 0) continue;
    const prev = result[prevIdx];

    // Kiểm tra toàn bộ khối câu hỏi liền trước (từ dòng "Câu X-1" tới i - 1) xem có tham chiếu tới hình vẽ và đã có ảnh nào chưa
    let prevQStartIdx = prevIdx;
    while (prevQStartIdx > 0 && !isQuestionStartPara(result[prevQStartIdx].fullText)) {
      if (isPartSectionHeaderPara(result[prevQStartIdx].fullText)) break;
      prevQStartIdx--;
    }
    let prevQuestionCombinedText = '';
    let prevQuestionHasImages = false;
    for (let k = prevQStartIdx; k < i; k++) {
      prevQuestionCombinedText += ' ' + result[k].fullText;
      if (result[k].images.length > 0) prevQuestionHasImages = true;
    }

    // Điều kiện 1: Ảnh floating có tọa độ dịch ngược lên trên (verticalOffsetEmu < -90000 ~ lệch lên trên > 7pt)
    const isDraggedUpward =
      Boolean(curr.hasFloatingAnchorImage) &&
      typeof curr.floatingVerticalOffsetEmu === 'number' &&
      curr.floatingVerticalOffsetEmu < -90000;

    // Điều kiện 2: Đoạn hiện tại bắt đầu một "Câu X" mới có mang ảnh floating, nhưng khối câu liền trước có cụm từ "hình bên / sơ đồ / đồ thị / phả hệ" mà chưa có ảnh, trong khi "Câu X" không nhắc tới hình
    const isMisplacedAtNextQuestionBoundary =
      isQuestionStartPara(curr.fullText) &&
      referencesImageInText(prevQuestionCombinedText) &&
      !prevQuestionHasImages &&
      !referencesImageInText(curr.fullText);

    if (isDraggedUpward || isMisplacedAtNextQuestionBoundary) {
      const targetPara = result[prevQStartIdx] || prev;
      targetPara.images.push(...curr.images);
      curr.images = [];
      curr.hasFloatingAnchorImage = false;
    }
  }

  // Điều kiện 3: Chỉ đẩy đoạn văn chỉ chứa ảnh vào "Câu X" kế tiếp NẾU trước đó chưa có câu hỏi nào trong Phần hiện tại
  // (Tránh việc ảnh đặt ở cuối Câu N - sau đáp án D - bị lấy nhầm sang Câu N+1!)
  let hasActiveQuestionInCurrentPart = false;
  for (let i = 0; i < result.length; i++) {
    const curr = result[i];
    const cleanTxt = curr.fullText.trim();
    if (isPartSectionHeaderPara(cleanTxt)) {
      hasActiveQuestionInCurrentPart = false;
      continue;
    }
    if (isQuestionStartPara(cleanTxt)) {
      hasActiveQuestionInCurrentPart = true;
      continue;
    }
    if (
      curr.images.length > 0 &&
      !cleanTxt &&
      i + 1 < result.length &&
      isQuestionStartPara(result[i + 1].fullText) &&
      !hasActiveQuestionInCurrentPart
    ) {
      result[i + 1].images = [...curr.images, ...result[i + 1].images];
      curr.images = [];
    }
  }

  return result.filter(
    (p) => p.fullText.trim().length > 0 || p.images.length > 0 || Boolean(p.attachedTable)
  );
}

/**
 * Sắp xếp lại thứ tự đoạn văn trong các hàng bảng 2 cột (nơi Cột 1 chỉ chứa Ảnh và Cột 2 chứa nội dung "Câu X..."):
 * Đảm bảo đoạn văn "Câu X..." luôn đi trước đoạn văn chỉ chứa Ảnh của cùng hàng bảng đó để ảnh gắn đúng vào "Câu X"!
 */
function collectOrderedParagraphsFromXmlDoc(xmlDoc: Document): Element[] {
  const allParas: Element[] = [];
  const allElements = xmlDoc.getElementsByTagName('*');
  for (let i = 0; i < allElements.length; i++) {
    if (getLocalTagName(allElements[i]) !== 'p') continue;
    const para = allElements[i];
    // Khung chữ (textbox) trong Word nằm đồng thời ở mc:Choice (wps:txbx) và
    // mc:Fallback (v:textbox) với nội dung GIỐNG HỆT nhau. Chỉ lấy bản Choice,
    // bỏ đoạn văn trong Fallback nếu Choice anh em cũng có txbxContent, nếu
    // không mỗi câu trong khung chữ bị nhân đôi thành 2 câu.
    let node: Node | null = para.parentNode;
    let insideFallback = false;
    let alternateContent: Element | null = null;
    while (node) {
      const el = node as Element;
      if (el.tagName) {
        const t = getLocalTagName(el);
        if (t === 'fallback') insideFallback = true;
        if (t === 'alternatecontent') {
          alternateContent = el;
          break;
        }
      }
      node = node.parentNode;
    }
    if (insideFallback && alternateContent) {
      const subs = alternateContent.getElementsByTagName('*');
      let choiceHasTextbox = false;
      for (let k = 0; k < subs.length; k++) {
        if (getLocalTagName(subs[k]) === 'choice') {
          const choiceSubs = subs[k].getElementsByTagName('*');
          for (let j = 0; j < choiceSubs.length; j++) {
            if (getLocalTagName(choiceSubs[j]) === 'txbxcontent') {
              choiceHasTextbox = true;
              break;
            }
          }
        }
        if (choiceHasTextbox) break;
      }
      if (choiceHasTextbox) continue;
    }
    allParas.push(para);
  }

  // Kiểm tra các hàng bảng <w:tr> có ô bên trái chỉ chứa hình ảnh và ô bên phải chứa chữ "Câu X..."
  const reorderedParas = [...allParas];
  const trNodes: Element[] = [];
  for (let i = 0; i < allElements.length; i++) {
    if (getLocalTagName(allElements[i]) === 'tr') {
      trNodes.push(allElements[i]);
    }
  }

  for (const tr of trNodes) {
    const tcNodes: Element[] = [];
    for (let c = 0; c < tr.childNodes.length; c++) {
      const ch = tr.childNodes[c] as Element;
      if (ch.tagName && getLocalTagName(ch) === 'tc') {
        tcNodes.push(ch);
      }
    }
    if (tcNodes.length !== 2) continue;

    const getDirectCellParas = (tc: Element): Element[] => {
      const res: Element[] = [];
      const walk = (el: Element) => {
        for (let k = 0; k < el.childNodes.length; k++) {
          const ch = el.childNodes[k] as Element;
          if (!ch.tagName) continue;
          const t = getLocalTagName(ch);
          if (t === 'tbl') continue;
          if (t === 'p') res.push(ch);
          else walk(ch);
        }
      };
      walk(tc);
      return res;
    };

    const getCellPlainText = (tc: Element): string => {
      let s = '';
      const sub = tc.getElementsByTagName('*');
      for (let k = 0; k < sub.length; k++) {
        if (getLocalTagName(sub[k]) === 't') {
          s += sub[k].textContent || '';
        }
      }
      return s.trim();
    };

    const cellHasImage = (tc: Element): boolean => {
      const sub = tc.getElementsByTagName('*');
      for (let k = 0; k < sub.length; k++) {
        const t = getLocalTagName(sub[k]);
        if (t === 'blip' || t === 'imagedata' || t === 'svgblip' || t === 'imglayer' || t === 'chart') {
          return true;
        }
      }
      return false;
    };

    const leftText = getCellPlainText(tcNodes[0]);
    const rightText = getCellPlainText(tcNodes[1]);
    // Nếu cột trái chỉ có ảnh (không có chữ) và cột phải có chữ câu hỏi -> Đưa các đoạn văn cột phải lên trước cột trái
    if (!leftText && cellHasImage(tcNodes[0]) && rightText.length > 0) {
      const leftParas = getDirectCellParas(tcNodes[0]);
      const rightParas = getDirectCellParas(tcNodes[1]);
      if (leftParas.length > 0 && rightParas.length > 0) {
        const firstIdx = reorderedParas.indexOf(leftParas[0]);
        const lastRightIdx = reorderedParas.indexOf(rightParas[rightParas.length - 1]);
        if (firstIdx !== -1 && lastRightIdx > firstIdx) {
          const combined = [...rightParas, ...leftParas];
          const spanLen = lastRightIdx - firstIdx + 1;
          if (spanLen === combined.length) {
            reorderedParas.splice(firstIdx, spanLen, ...combined);
          }
        }
      }
    }
  }

  return reorderedParas;
}

/**
 * Bóc tách cây XML của file Word (.docx) thành danh sách các đoạn văn kèm:
 * - ENGINE 1.1: Tự động sửa lỗi Hình ảnh trôi nổi (wp:anchor) & Tự động gom mảnh sơ đồ (Auto-Grouping)
 * - ENGINE 1.2: Hàn gắn công thức bị gãy (Equation Stitcher) & Sửa kiểu gen gạch chân (<u>AB</u>/ab -> \frac{AB}{ab})
 * - ENGINE 1.3: Gỡ bỏ chế độ bảng đè chữ (<w:tblpPr>) & Tái cân bằng bảng phương án
 * - ENGINE 2: Chuyển đổi OMML (<m:oMath>) + MathType OLE Object (<w:object>) kèm Fallback ảnh nhúng
 */
function extractParagraphsFromDocxXml(
  xmlString: string,
  mediaMap: Map<string, { dataUrl: string; fileName: string }>,
  numberingCtx?: DocxNumberingContext,
  oleEmbeddingsMap?: Map<string, string>
): ParsedParagraph[] {
  // ENGINE 1.3a: Gỡ bỏ hoàn toàn thuộc tính bảng trôi nổi đè chữ (<w:tblpPr .../>) ngay trên XML để mọi bảng trở về chế độ In-line/Block độc lập
  // LƯU Ý QUAN TRỌNG: KHÔNG xóa <mc:Fallback> ở đây vì các hình vẽ Shape/Canvas/MathType lưu ảnh preview <v:imagedata> bên trong <mc:Fallback>!
  const cleanXml = xmlString
    .replace(/^\uFEFF/, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/<(?:\w+:)?tblpPr\b[^>]*\/?>/gi, '');

  const parser = new DOMParser();
  const xmlDoc = parser.parseFromString(cleanXml, 'application/xml');

  const pNodes = collectOrderedParagraphsFromXmlDoc(xmlDoc);

  // Nếu DOMParser gặp lỗi <parsererror> (do file Word thiếu khai báo namespace từ WPS/PDF2Word) -> Chuyển ngay sang bộ đọc Regex XML (có kèm mediaMap!)
  if (pNodes.length === 0 || xmlDoc.getElementsByTagName('parsererror').length > 0) {
    const regexParas = extractParagraphsFromDocxXmlRegex(cleanXml, mediaMap);
    if (regexParas.length > 0) {
      return regexParas;
    }
  }

  const consumedImageNodes = new WeakSet<Element>();

  // Nhận diện trước các bảng dữ liệu / bảng ghép đôi Cột A - Cột B nằm bên trong câu hỏi
  const firstParaToTableMap = new Map<
    Element,
    { table: ExamStemTable; tableImages: ExamImageAttachment[] }
  >();
  const skippedTableParas = new Set<Element>();
  const allDocEls = xmlDoc.getElementsByTagName('*');
  const tblNodes: Element[] = [];
  for (let i = 0; i < allDocEls.length; i++) {
    if (getLocalTagName(allDocEls[i]) === 'tbl') {
      tblNodes.push(allDocEls[i]);
    }
  }
  for (const tbl of tblNodes) {
    const extractedTable = tryExtractDataOrMatchingTable(tbl);
    if (extractedTable) {
      const innerParas: Element[] = [];
      const tblSubEls = tbl.getElementsByTagName('*');
      for (let k = 0; k < tblSubEls.length; k++) {
        if (getLocalTagName(tblSubEls[k]) === 'p') {
          innerParas.push(tblSubEls[k]);
        }
      }
      if (innerParas.length > 0) {
        const tblImgs = extractImagesFromElement(tbl, mediaMap, consumedImageNodes, true);
        firstParaToTableMap.set(innerParas[0], {
          table: extractedTable,
          tableImages: tblImgs,
        });
        for (let k = 1; k < innerParas.length; k++) {
          skippedTableParas.add(innerParas[k]);
        }
      }
    }
  }

  const rawExtractedParagraphs: ParsedParagraph[] = [];
  const listCounters = new Map<string, number>();

  for (let i = 0; i < pNodes.length; i++) {
    const p = pNodes[i];
    if (skippedTableParas.has(p)) {
      continue;
    }
    const attachedDataTableEntry = firstParaToTableMap.get(p);
    if (attachedDataTableEntry) {
      rawExtractedParagraphs.push({
        fullText: '',
        runs: [],
        hasUnderline: false,
        hasRed: false,
        hasFormula: false,
        isAutoNumbered: false,
        images: attachedDataTableEntry.tableImages,
        attachedTable: attachedDataTableEntry.table,
      });
      continue;
    }
    const runs: ParsedRun[] = [];
    let hasFormula = false;
    let rawFormulaXml: string | undefined;
    let formulaLatex: string | undefined;

    let pPr: Element | null = null;
    for (let c = 0; c < p.childNodes.length; c++) {
      const ch = p.childNodes[c] as Element;
      if (ch.tagName && getLocalTagName(ch) === 'ppr') {
        pPr = ch;
        break;
      }
    }

    let isAutoNumbered = false;
    let resolvedNumId = '';
    let resolvedIlvl = '0';
    let styleInfo: DocxStyleInfo | undefined;
    let paraRPrNode: Element | null = null;

    if (pPr) {
      const pPrChildren = pPr.getElementsByTagName('*');
      for (let c = 0; c < pPrChildren.length; c++) {
        const el = pPrChildren[c];
        const tName = getLocalTagName(el);
        if (tName === 'pstyle') {
          const sId = getXmlAttr(el, 'val');
          if (sId && numberingCtx?.stylesMap.has(sId)) {
            styleInfo = numberingCtx.stylesMap.get(sId);
          }
        } else if (tName === 'numpr') {
          isAutoNumbered = true;
        } else if (tName === 'numid') {
          resolvedNumId = getXmlAttr(el, 'val');
        } else if (tName === 'ilvl') {
          resolvedIlvl = getXmlAttr(el, 'val') || '0';
        } else if (tName === 'rpr' && !paraRPrNode) {
          paraRPrNode = el;
        }
      }
    }

    if (!resolvedNumId && styleInfo?.numId) {
      resolvedNumId = styleInfo.numId;
      resolvedIlvl = styleInfo.ilvl || '0';
      if (resolvedNumId !== '0') {
        isAutoNumbered = true;
      }
    }
    if (resolvedNumId === '0') {
      isAutoNumbered = false;
    }

    const paragraphImages = extractImagesFromElement(p, mediaMap, consumedImageNodes, false);
    const floatingInfo = inspectFloatingAnchorInParagraph(p);

    // ENGINE 1.1b: Nếu đoạn văn không có ảnh bitmap nhưng có cụm các shape vẽ rời rạc (Auto-Grouping), gộp thành 1 ảnh PNG phẳng
    if (paragraphImages.length === 0) {
      const groupedDiagramImg = tryAutoGroupVectorShapesInParagraph(p);
      if (groupedDiagramImg) {
        paragraphImages.push(groupedDiagramImg);
      }
    }

    const paraLevelProps = inspectRunProperties(paraRPrNode);

    // Đệ quy duyệt qua mọi thẻ bao bên trong <w:p> (không đi xuyên vào <w:p>, <w:tbl> hoặc <w:txbxContent> con để tránh gộp trùng Textbox)
    const collectRunsFromContainer = (container: Element) => {
      const cNodes = container.childNodes;
      for (let j = 0; j < cNodes.length; j++) {
        const child = cNodes[j] as Element;
        if (!child.tagName) continue;
        const localTag = getLocalTagName(child);

        if (
          localTag === 'ppr' ||
          localTag === 'rpr' ||
          localTag === 'del' ||
          localTag === 'movefrom' ||
          localTag === 'fallback' ||
          localTag === 'p' ||
          localTag === 'tbl' ||
          localTag === 'txbxcontent'
        ) {
          continue;
        }

        if (localTag === 'r') {
          let rPr: Element | null = null;
          for (let k = 0; k < child.childNodes.length; k++) {
            const rc = child.childNodes[k] as Element;
            if (rc.tagName && getLocalTagName(rc) === 'rpr') {
              rPr = rc;
              break;
            }
          }
          const props = inspectRunProperties(rPr, paraRPrNode);

          let text = '';
          let hasInlineMath = false;
          // dataUrl của các ảnh preview thuộc về MathType object đã khôi phục
          // được LaTeX trong chính run này — phải loại khỏi ảnh của run/đoạn
          // để công thức không hiển thị trùng hai lần (vừa chữ vừa hình)
          const suppressedImageDataUrls = new Set<string>();

          for (let k = 0; k < child.childNodes.length; k++) {
            const rChild = child.childNodes[k] as Element;
            if (!rChild.tagName) continue;
            const rTag = getLocalTagName(rChild);

            if (rTag === 't') {
              text += normalizeVietnameseExamText(rChild.textContent || '');
            } else if (rTag === 'sym') {
              const symFont = getXmlAttr(rChild, 'font') || 'Symbol';
              const symChar = getXmlAttr(rChild, 'char');
              const decodedSym = decodeWordSymChar(symFont, symChar);
              if (decodedSym) text += decodedSym;
            } else if (rTag === 'tab') {
              text += '\t';
            } else if (rTag === 'br' || rTag === 'cr') {
              text += '\n';
            } else if (rTag === 'nobreakhyphen') {
              text += '-';
            } else if (rTag === 'instrtext') {
              const instr = (rChild.textContent || '').trim();
              if (/^(?:SEQ|AUTONUM)/i.test(instr)) {
                isAutoNumbered = true;
              }
            } else if (rTag === 'omath' || rTag === 'omathpara') {
              hasInlineMath = true;
              const latex = ommlToLatexWithFallback(rChild);
              if (latex) {
                text += ` $${latex}$ `;
              } else {
                // Khối OMML không chứa ký tự đọc được: đánh dấu vị trí mất thay vì nuốt mất không dấu vết
                text += ` ${LOST_FORMULA_MARKER} `;
                recordHollowGapWarning('khối OMML rỗng trong run văn bản');
              }
            } else if (rTag === 'object') {
              // ENGINE 2: Bóc tách MathType OLE Object (<w:object>) + Fallback ảnh nhúng của object nếu bị lỗi
              hasInlineMath = true;
              let extractedMath = '';

              const objSubEls = rChild.getElementsByTagName('*');
              // 1. Kiểm tra thuộc tính alt / title / o:title trong <v:shape> (chỉ lấy nếu thực sự là công thức LaTeX, không phải tên file)
              for (let s = 0; s < objSubEls.length; s++) {
                const shp = objSubEls[s];
                if (getLocalTagName(shp) === 'shape') {
                  const alt = (
                    shp.getAttribute('alt') ||
                    shp.getAttribute('title') ||
                    shp.getAttribute('o:title') ||
                    ''
                  ).trim();
                  if (
                    alt &&
                    /[\\^_]|\\(?:frac|sqrt|vec|int|sum|lim|alpha|beta|Delta|Omega)/.test(alt)
                  ) {
                    extractedMath = alt;
                    break;
                  }
                }
              }

              // 2. Kiểm tra thuộc tính o:title hoặc stream MTEF nhị phân trong <o:OLEObject>
              if (!extractedMath) {
                for (let o = 0; o < objSubEls.length; o++) {
                  const ole = objSubEls[o];
                  if (getLocalTagName(ole) === 'oleobject') {
                    const oleRId =
                      ole.getAttribute('r:id') || ole.getAttribute('id') || '';
                    if (oleRId && oleEmbeddingsMap?.has(oleRId)) {
                      extractedMath = oleEmbeddingsMap.get(oleRId) || '';
                      if (extractedMath) break;
                    }
                  }
                }
              }

              // 3. Kiểm tra thẻ công thức OMML nhúng bên trong object
              if (!extractedMath) {
                for (let m = 0; m < objSubEls.length; m++) {
                  if (getLocalTagName(objSubEls[m]) === 'omath') {
                    extractedMath = ommlToLatexWithFallback(objSubEls[m]);
                    break;
                  }
                }
              }

              if (extractedMath) {
                text += ` $${extractedMath}$ `;
                // Công thức đã thành LaTeX thật: gỡ ảnh preview của chính
                // object này khỏi ảnh đoạn văn (tránh trùng lặp hiển thị)
                const ownPreviewImgs = extractImagesFromElement(rChild, mediaMap);
                for (const pv of ownPreviewImgs) {
                  suppressedImageDataUrls.add(pv.dataUrl);
                  for (let pi = paragraphImages.length - 1; pi >= 0; pi--) {
                    if (paragraphImages[pi].dataUrl === pv.dataUrl) {
                      paragraphImages.splice(pi, 1);
                    }
                  }
                }
              } else {
                // FALLBACK BẤT TỬ: Nếu đối tượng MathType không có chuỗi LaTeX nhúng,
                // tự động trích xuất ảnh preview (v:imagedata) của chính object đó gắn vào paragraphImages
                const fallbackObjImgs = extractImagesFromElement(rChild, mediaMap);
                for (const fbImg of fallbackObjImgs) {
                  if (!paragraphImages.some((existing) => existing.dataUrl === fbImg.dataUrl)) {
                    paragraphImages.push(fbImg);
                  }
                }
              }
            } else if (rTag === 'drawing') {
              // Chỉ bóc tách chú thích công thức trong DrawingML (<wp:docPr descr="...">) nếu thực sự là biểu thức LaTeX (có \, ^, _ và không phải tên file ảnh)
              const drwSubEls = rChild.getElementsByTagName('*');
              for (let d = 0; d < drwSubEls.length; d++) {
                if (getLocalTagName(drwSubEls[d]) === 'docpr') {
                  const descr = (drwSubEls[d].getAttribute('descr') || '').trim();
                  if (
                    descr &&
                    /[\\^_]|\\(?:frac|sqrt|vec|int|sum|lim|alpha|beta|Delta|Omega)/.test(descr) &&
                    !/\.(?:png|jpe?g|gif|bmp|svg|wmf|emf|webp|tiff?)\b|https?:\/\/|^[a-zA-Z]:\\|^QR_Code|^figure_|picture|image|screenshot|diagram|HINH_ANH|Hình minh họa|Câu\s+\d+/i.test(
                      descr
                    )
                  ) {
                    hasInlineMath = true;
                    text += ` $${descr}$ `;
                  }
                  break;
                }
              }
            }
          }

          const runImagesAll = extractImagesFromElement(child, mediaMap);
          const runImages =
            suppressedImageDataUrls.size > 0
              ? runImagesAll.filter((im) => !suppressedImageDataUrls.has(im.dataUrl))
              : runImagesAll;

          if (text || runImages.length > 0 || hasInlineMath) {
            const formattedText =
              props.vertAlign === 'subscript' && text.trim()
                ? `_{${text.trim()}}`
                : props.vertAlign === 'superscript' && text.trim()
                ? `^{${text.trim()}}`
                : text;
            runs.push({
              text: formattedText,
              isUnderline: Boolean(props.isUnderline || styleInfo?.isUnderline),
              isRed: Boolean(props.isRed || styleInfo?.isRed),
              isBold: Boolean(props.isBold || styleInfo?.isBold),
              vertAlign: props.vertAlign,
              hasFormula: Boolean(props.vertAlign || hasInlineMath),
              images: runImages.length > 0 ? runImages : undefined,
            });
          }
        } else if (localTag === 'omath' || localTag === 'omathpara') {
          hasFormula = true;
          const latex = ommlToLatexWithFallback(child);
          rawFormulaXml = new XMLSerializer().serializeToString(child);
          formulaLatex = latex;
          if (latex) {
            // ENGINE 1.2a: Equation Stitcher ngay tại lúc thu thập <m:oMath> liên tiếp
            const prevRun = runs.length > 0 ? runs[runs.length - 1] : null;
            if (
              prevRun &&
              prevRun.hasFormula &&
              /\$\s*$/.test(prevRun.text) &&
              !prevRun.isUnderline &&
              !prevRun.isRed
            ) {
              prevRun.text = prevRun.text.replace(/\$\s*$/, ` ${latex}$ `);
            } else {
              runs.push({
                text: ` $${latex}$ `,
                isUnderline: false,
                isRed: false,
                isBold: false,
                hasFormula: true,
              });
            }
          } else {
            // Khối OMML không đọc được ký tự nào: giữ dấu vết vị trí mất công thức
            runs.push({
              text: ` ${LOST_FORMULA_MARKER} `,
              isUnderline: false,
              isRed: false,
              isBold: false,
              hasFormula: true,
            });
            recordHollowGapWarning('khối OMML rỗng ở cấp đoạn văn');
          }
        } else {
          if (localTag === 'fldsimple') {
            const instr = getXmlAttr(child, 'instr');
            if (/SEQ|AUTONUM/i.test(instr)) {
              isAutoNumbered = true;
            }
          }
          collectRunsFromContainer(child);
        }
      }
    };

    collectRunsFromContainer(p);

    // Giải mã nhãn đánh số tự động từ word/numbering.xml (nếu có)
    if (isAutoNumbered && resolvedNumId && numberingCtx && runs.length > 0) {
      const absId = numberingCtx.numToAbstractMap.get(resolvedNumId);
      const lvlMap = absId ? numberingCtx.abstractLevelsMap.get(absId) : undefined;
      const lvlInfo = lvlMap?.get(resolvedIlvl);

      if (lvlInfo) {
        const joinedPreview = runs.map((r) => r.text).join('').trim();
        const isSectionOrAdminHeading =
          isEssaySectionHeader(joinedPreview) ||
          isAdministrativeExamHeader(joinedPreview) ||
          isExamInstructionLine(joinedPreview) ||
          /^(?:[*#•+\-–—\s])*(?:(?:[IVX]+|\d+|[A-D])\s*[.:\-–—)]\s*)?PHẦN\s*(?:IV|III|II|I|4|3|2|1|[A-D])\b/i.test(
            joinedPreview
          ) ||
          /^(?:[-–—_*=~•\s]{2,}\s*)?HẾT\b/i.test(joinedPreview) ||
          /^(?:[*#•+\-–—\s])*(?:BẢNG\s+ĐÁP\s+ÁN|ĐÁP\s+ÁN|HƯỚNG\s+DẪN\s+CHẤM|HƯỚNG\s+DẪN\s+GIẢI|LỜI\s+GIẢI)\b/i.test(
            joinedPreview
          );

        if (isSectionOrAdminHeading) {
          // Không đánh số tự động "Câu X." vào dòng tiêu đề PHẦN I/II/III/IV hoặc Tự luận
          isAutoNumbered = false;
        } else {
          const counterKey = `${resolvedNumId}:${resolvedIlvl}`;
          const startAt =
            numberingCtx.numStartOverrideMap.get(resolvedNumId) ?? lvlInfo.start;
          const currentCount = (listCounters.get(counterKey) ?? startAt - 1) + 1;
          listCounters.set(counterKey, currentCount);

          // Reset bộ đếm của các cấp con sâu hơn (ilvl lớn hơn)
          const ilvlNum = parseInt(resolvedIlvl, 10) || 0;
          for (const key of Array.from(listCounters.keys())) {
            const [kNumId, kIlvl] = key.split(':');
            if (kNumId === resolvedNumId && (parseInt(kIlvl, 10) || 0) > ilvlNum) {
              listCounters.delete(key);
            }
          }

          const isParaHighlighted =
            paraLevelProps.isUnderline ||
            paraLevelProps.isRed ||
            lvlInfo.isUnderline ||
            lvlInfo.isRed;

          if (lvlInfo.numFmt === 'bullet') {
            isAutoNumbered = false;
          } else if (
            lvlInfo.numFmt === 'upperLetter' &&
            !/^[*#]?[A-D]\s*[.:)\-–—]/.test(joinedPreview)
          ) {
            const letters = ['A', 'B', 'C', 'D'];
            const letter = letters[(currentCount - 1) % 4];
            runs.unshift({
              text: `${isParaHighlighted ? '*' : ''}${letter}. `,
              isUnderline: isParaHighlighted,
              isRed: isParaHighlighted,
              isBold: true,
              hasFormula: false,
            });
            isAutoNumbered = false;
          } else if (
            lvlInfo.numFmt === 'lowerLetter' &&
            !/^[*#]?[a-d]\s*[).:\-–—]/.test(joinedPreview)
          ) {
            const letters = ['a', 'b', 'c', 'd'];
            const letter = letters[(currentCount - 1) % 4];
            runs.unshift({
              text: `${isParaHighlighted ? '*' : ''}${letter}) `,
              isUnderline: isParaHighlighted,
              isRed: isParaHighlighted,
              isBold: true,
              hasFormula: false,
            });
            isAutoNumbered = false;
          } else if (
            (lvlInfo.numFmt === 'decimal' || lvlInfo.numFmt === 'decimalZero') &&
            !/^(?:Câu|Bài|Question|\d+\s*[.:)])/i.test(joinedPreview) &&
            !/^[*#]?[A-Da-d]\s*[.:)\-–—]/.test(joinedPreview)
          ) {
            runs.unshift({
              // Cấp 0 là câu hỏi; cấp sâu là ý con, chỉ giữ số thứ tự
              // thường để không bị mở thành câu hỏi riêng.
              text: ilvlNum === 0 ? `Câu ${currentCount}. ` : `${currentCount}. `,
              isUnderline: false,
              isRed: false,
              isBold: true,
              hasFormula: false,
            });
          }
        }
      }
    }

    // Nếu đoạn văn có <w:pPr><w:rPr> gạch chân hoặc tô đỏ ở đầu ý a), b), c), d) hoặc A., B., C., D.
    if (paraRPrNode && runs.length > 0) {
      if (
        (paraLevelProps.isUnderline || paraLevelProps.isRed) &&
        /^\s*[*#]?[a-dA-D]\s*[).:\-–—]/.test(runs[0].text)
      ) {
        runs[0] = {
          ...runs[0],
          isUnderline: runs[0].isUnderline || paraLevelProps.isUnderline,
          isRed: runs[0].isRed || paraLevelProps.isRed,
        };
      }
    }

    // ENGINE 1.2: Chữa lỗi kiểu gen Sinh học gạch chân tử số (<u>AB</u>/ab -> $\frac{AB}{ab}$) trước khi đánh dấu đáp án gạch chân
    const bioHealedRuns = healUnderlinedBiologyGenotypeRuns(runs);
    const finalRuns = injectFormattingMarkersIntoRuns(bioHealedRuns);

    const fullText = normalizeVietnameseExamText(finalRuns.map((r) => r.text).join('')).trim();
    if (fullText || paragraphImages.length > 0) {
      const rawPara: ParsedParagraph = {
        fullText,
        runs: finalRuns,
        hasUnderline: finalRuns.some((r) => r.isUnderline && r.text.trim().length > 0),
        hasRed: finalRuns.some((r) => r.isRed && r.text.trim().length > 0),
        hasFormula: hasFormula || finalRuns.some((r) => r.hasFormula),
        isAutoNumbered,
        numberingLevel: parseInt(resolvedIlvl || '0', 10) || 0,
        images: paragraphImages,
        rawFormulaXml,
        formulaLatex,
        hasFloatingAnchorImage: floatingInfo.hasFloatingAnchor,
        floatingVerticalOffsetEmu: floatingInfo.verticalOffsetEmu,
      };
      const deClumped = splitClumpedParagraphIntoLogicalParagraphs(rawPara);
      rawExtractedParagraphs.push(...deClumped);
    }
  }

  // Thực thi ENGINE 1.1a Spatial Ownership Heuristic trước khi ghép tiêu đề bảng
  const spatiallyHealedParagraphs = healFloatingImagesSpatialOwnership(rawExtractedParagraphs);
  return mergeStandaloneTableHeadersAndOptions(spatiallyHealedParagraphs);
}

/**
 * Kiểm tra xem một khoảng vị trí ký tự [start, end) trong đoạn văn có chứa run gạch chân hoặc tô đỏ không
 */
function checkRangeHighlight(
  runs: ParsedRun[],
  fullRawText: string,
  segmentText: string,
  approxStartIndex: number,
  fullSegmentWithPrefix?: string
): { isUnderline: boolean; isRed: boolean } {
  const cleanFull = (fullSegmentWithPrefix || '').trim();
  const cleanSeg = segmentText.trim();
  if (!cleanFull && !cleanSeg) return { isUnderline: false, isRed: false };

  // Ưu tiên tìm vị trí bắt đầu từ cả cụm có nhãn (ví dụ "a) Phát biểu...") để kiểm tra được cả gạch chân/tô đỏ ở chữ cái đầu dòng 'a', 'b', 'c', 'd'
  let startIdx = -1;
  let endIdx = -1;

  if (cleanFull) {
    startIdx = fullRawText.indexOf(cleanFull, Math.max(0, approxStartIndex - 12));
    if (startIdx === -1) {
      startIdx = fullRawText.indexOf(cleanFull);
    }
    if (startIdx !== -1) {
      endIdx = startIdx + cleanFull.length;
    }
  }

  if (startIdx === -1 && cleanSeg) {
    const bodyIdx = fullRawText.indexOf(cleanSeg, Math.max(0, approxStartIndex - 12));
    const resolvedBodyIdx = bodyIdx !== -1 ? bodyIdx : fullRawText.indexOf(cleanSeg);
    if (resolvedBodyIdx !== -1) {
      // Lùi lại tối đa 6 ký tự trước phần nội dung để bao trùm cả nhãn "a) ", "b) ", "c) ", "d) "
      startIdx = Math.max(0, resolvedBodyIdx - 6);
      endIdx = resolvedBodyIdx + cleanSeg.length;
    }
  }

  if (startIdx === -1) {
    return {
      isUnderline: runs.some((r) => r.isUnderline && r.text.trim().length > 0),
      isRed: runs.some((r) => r.isRed && r.text.trim().length > 0),
    };
  }

  let cursor = 0;
  let isUnderline = false;
  let isRed = false;

  for (const run of runs) {
    const runStart = cursor;
    const runEnd = cursor + run.text.length;
    cursor = runEnd;

    if (runEnd > startIdx && runStart < endIdx && run.text.length > 0) {
      // Chấp nhận cả trường hợp người dùng chỉ gạch chân chữ cái 'a' hoặc dấu ')' hoặc khoảng trắng đi kèm 'a) '
      if (run.isUnderline) isUnderline = true;
      if (run.isRed) isRed = true;
    }
  }

  return { isUnderline, isRed };
}

interface MarkerMatch {
  label: string;
  markerStart: number;
  contentStart: number;
  isStarred: boolean;
}

/**
 * Tìm chuỗi vị trí 4 mốc tuần tự (A -> B -> C -> D) hoặc (a -> b -> c -> d) trong một khối văn bản bị dính chùm
 * Hỗ trợ cả trường hợp dính sát vào dấu chấm/chữ phía trước: "...câu hỏi?A. Đáp án 1.B. Đáp án 2.C. Đáp án 3.D. Đáp án 4"
 * Tuyệt đối không dùng dấu '-' làm dấu phân cách để không cắt nhầm kiểu hình A-B- hoặc liên kết A-T, G-C
 */
function findOrderedFourMarkers(
  text: string,
  targetLabels: [string, string, string, string],
  caseSensitive: boolean
): [MarkerMatch, MarkerMatch, MarkerMatch, MarkerMatch] | null {
  const candidatesBySlot: MarkerMatch[][] = [[], [], [], []];
  const isLowerTarget = targetLabels[0] === 'a';

  for (let slot = 0; slot < 4; slot++) {
    const lbl = targetLabels[slot];
    const flags = caseSensitive ? 'g' : 'gi';
    // Với ý a), b), c), d) ở Phần II: Không cho phép đứng ngay sau chữ cái hoặc dấu '(' để tránh bắt nhầm kiểu gen (aa), (bb), (ab)
    const boundaryPattern = isLowerTarget
      ? `(?:^|[\\s\\t\\n.;:?!])([*#]?\\s*(${lbl})\\s*[).:])(?:\\s+|$)`
      : `(?:^|[\\s\\t\\n.;:?!)"'”’\\]]|(?<=[a-zà-ỹ0-9%°]))([*#]?\\s*(${lbl})\\s*[.:)])\\s*`;

    const regex = new RegExp(boundaryPattern, flags);

    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      const fullMatch = m[0];
      const markerGroup = m[1];
      const markerOffsetInMatch = fullMatch.indexOf(markerGroup);
      const markerStart = m.index + (markerOffsetInMatch >= 0 ? markerOffsetInMatch : 0);
      const contentStart = m.index + fullMatch.length;
      const isStarred = markerGroup.startsWith('*') || markerGroup.startsWith('#');

      candidatesBySlot[slot].push({
        label: targetLabels[slot],
        markerStart,
        contentStart,
        isStarred,
      });

      if (m.index === regex.lastIndex) {
        regex.lastIndex++;
      }
    }
  }

  if (candidatesBySlot.some((arr) => arr.length === 0)) {
    return null;
  }

  // Duyệt từ cuối lên đầu để ưu tiên bộ 4 phương án A -> B -> C -> D nằm ở phần cuối câu hỏi
  // (Tránh nhầm với "Vitamin A.", "Gen A.", "Nhóm máu B." nằm trong phần dẫn đề bài)
  for (let iD = candidatesBySlot[3].length - 1; iD >= 0; iD--) {
    const mD = candidatesBySlot[3][iD];
    for (let iC = candidatesBySlot[2].length - 1; iC >= 0; iC--) {
      const mC = candidatesBySlot[2][iC];
      if (mC.contentStart > mD.markerStart) continue;
      for (let iB = candidatesBySlot[1].length - 1; iB >= 0; iB--) {
        const mB = candidatesBySlot[1][iB];
        if (mB.contentStart > mC.markerStart) continue;
        for (let iA = candidatesBySlot[0].length - 1; iA >= 0; iA--) {
          const mA = candidatesBySlot[0][iA];
          if (mA.contentStart <= mB.markerStart) {
            return [mA, mB, mC, mD];
          }
        }
      }
    }
  }

  return null;
}

/**
 * Dấu đánh dấu vị trí công thức đã bị mất trong lúc đọc file (MathType/Equation bị rơi).
 * NGUYÊN TẮC BẤT DI BẤT DỊCH: Hệ thống TUYỆT ĐỐI KHÔNG tự bịa công thức thay thế
 * (trước đây bộ vá từng tự chèn $AB$, $\triangle ABC$, $y = f(x)$... vào chỗ trống,
 * khiến đề in ra sai nội dung). Vị trí mất phải được đánh dấu rõ ràng để giáo viên
 * nhìn thấy và bổ sung lại từ đề gốc.
 */
export const LOST_FORMULA_MARKER = '[MẤT CÔNG THỨC]';

const hollowGapHealWarnings: string[] = [];

/** Danh sách cảnh báo mất công thức đã ghi nhận (kênh báo cáo khi đọc file / khi vá). */
export function getHollowGapHealWarnings(): string[] {
  return [...hollowGapHealWarnings];
}

export function clearHollowGapHealWarnings(): void {
  hollowGapHealWarnings.length = 0;
}

function recordHollowGapWarning(contextSnippet: string): void {
  const msg = `Công thức bị mất khi đọc file tại vị trí "...${contextSnippet.slice(0, 90)}..." — đã chèn dấu ${LOST_FORMULA_MARKER} thay vì tự bịa nội dung, giáo viên vui lòng bổ sung lại công thức từ đề gốc.`;
  if (!hollowGapHealWarnings.includes(msg)) {
    hollowGapHealWarnings.push(msg);
  }
}

/**
 * Chuyển 1 khối OMML sang LaTeX; nếu bộ chuyển cho chuỗi rỗng thì lùi về ghép
 * toàn bộ ký tự <m:t> bên trong (dạng tuyến tính) để không mất trắng nội dung.
 * Chỉ trả '' khi khối OMML thật sự không chứa ký tự nào đọc được.
 */
export function ommlToLatexWithFallback(mathNode: Element): string {
  const latex = ommlToLatex(mathNode);
  if (latex && latex.trim()) return latex;
  const subEls = mathNode.getElementsByTagName('*');
  let linear = '';
  for (let i = 0; i < subEls.length; i++) {
    const ln = (
      subEls[i].localName ||
      subEls[i].tagName.split(':').pop() ||
      ''
    ).toLowerCase();
    if (ln === 't') linear += subEls[i].textContent || '';
  }
  return linear.trim();
}

/**
 * Vá các khoảng trống ngữ cảnh bị rỗng giữa các từ do MathType/Equation bị rơi.
 * CHỈ được phép: chuẩn hóa khoảng trắng/dấu câu và ĐÁNH DẤU vị trí mất công thức
 * bằng [MẤT CÔNG THỨC] kèm ghi cảnh báo. TUYỆT ĐỐI KHÔNG chèn công thức mẫu tự bịa.
 */
export function healHollowedContextGaps(rawText: string): string {
  if (!rawText) return '';
  let healed = rawText;
  const M = LOST_FORMULA_MARKER;
  const mark = (fullMatch: string, replacement: string): string => {
    recordHollowGapWarning(fullMatch.replace(/\s+/g, ' ').trim());
    return replacement;
  };

  healed = healed.replace(
    /\b(Cho\s+đoạn\s+thẳng)\s{2,}(và\s+hai\s+điểm)\s{2,}(thuộc\s+đoạn\s+thẳng)\s{2,}/gi,
    (m: string, g1: string, g2: string, g3: string) =>
      mark(m, `${g1} ${M} ${g2} ${M} ${g3} ${M} `)
  );
  healed = healed.replace(
    /\b(Cho\s+đoạn\s+thẳng)\s{2,}(và)/gi,
    (m: string, g1: string, g2: string) => mark(m, `${g1} ${M} ${g2}`)
  );
  healed = healed.replace(
    /\b(hai\s+điểm)\s{2,}(thuộc)/gi,
    (m: string, g1: string, g2: string) => mark(m, `${g1} ${M} ${g2}`)
  );
  healed = healed.replace(
    /\b(thuộc\s+đoạn\s+thẳng)\s{2,}([.,;:\s]|$)/gi,
    (m: string, g1: string, g2: string) => mark(m, `${g1} ${M}${g2}`)
  );
  healed = healed.replace(
    /\b(Độ\s+dài\s+của\s+(?:vectơ|véc-tơ|vecto))\s{2,}(bằng)/gi,
    (m: string, g1: string, g2: string) => mark(m, `${g1} ${M} ${g2}`)
  );
  healed = healed.replace(
    /\b(tam\s+giác)\s{2,}(vuông|cân|đều|nhọn|tù|có)/gi,
    (m: string, g1: string, g2: string) => mark(m, `${g1} ${M} ${g2}`)
  );
  healed = healed.replace(
    /\b(góc)\s{2,}(bằng|có\s+số\s+đo|là\s+góc)/gi,
    (m: string, g1: string, g2: string) => mark(m, `${g1} ${M} ${g2}`)
  );
  healed = healed.replace(
    /\b(hàm\s+số)\s{2,}(đồng\s+biến|nghịch\s+biến|liên\s+tục|có\s+đạo\s+hàm|xác\s+định)/gi,
    (m: string, g1: string, g2: string) => mark(m, `${g1} ${M} ${g2}`)
  );
  healed = healed.replace(
    /\b(tích\s+vô\s+hướng)\s{2,}(bằng|của)/gi,
    (m: string, g1: string, g2: string) => mark(m, `${g1} ${M} ${g2}`)
  );
  healed = healed.replace(
    /\b(hệ\s+phương\s+trình)\s{2,}(có|vô|thỏa)/gi,
    (m: string, g1: string, g2: string) => mark(m, `${g1} ${M} ${g2}`)
  );

  healed = healed.replace(/[ \t]{2,}/g, ' ');

  return healed;
}

/**
 * Lệnh cưỡng chế chống đáp án rỗng (Strict Non-Empty Rule) cho Phần I:
 * Nghiêm cấm tuyệt đối xuất ra các phương án rỗng nội dung dạng A. . / B. . / C. . / D. . hoặc A. A / B. B
 */
export function sanitizeAndEnforceNonEmptyOptionText(
  rawText: string,
  label: 'A' | 'B' | 'C' | 'D',
  _slotIdx: number,
  _stemText: string,
  _questionRuns?: ParsedRun[]
): string {
  let clean = (rawText || '').trim();
  clean = clean.replace(new RegExp(`^[*#]?\\s*${label}\\s*[.:)]\\s*`, 'i'), '').trim();

  const isInvalid =
    clean.length === 0 ||
    /^[.\-_:,;?!]+$/.test(clean);

  if (isInvalid) {
    // Nội dung thật của phương án có thể nằm ở ẢNH đính kèm của chính phương án
    // đó (công thức MathType dạng hình SVG). TUYỆT ĐỐI không lấy công thức của
    // toàn bộ câu hỏi lấp vào phương án rỗng như trước đây — đó là bịa nội dung
    // sai vị trí (mọi phương án đều hiển thị công thức của thân câu). Phương án
    // không có chữ thì để rỗng trung thực, phần hình của nó vẫn còn nguyên.
    return '';
  }

  return clean;
}

/**
 * Làm sạch nội dung các mệnh đề a), b), c), d) ở Phần II (Đúng/Sai):
 * Giữ nguyên 100% nội dung từ giáo viên, không tự bịa mệnh đề giả.
 */
export function sanitizeAndEnforceNonEmptySubItemText(
  rawText: string,
  label: 'a' | 'b' | 'c' | 'd',
  _slotIdx: number,
  _stemText: string,
  _questionRuns?: ParsedRun[]
): string {
  let clean = (rawText || '').trim();
  clean = clean.replace(new RegExp(`^[*#]?\\s*${label}\\s*[).:]\\s*`, 'i'), '').trim();

  const isInvalid =
    clean.length === 0 ||
    /^[.\-_:,;?!]+$/.test(clean);

  if (isInvalid) {
    // Như Phần I: không lấp công thức của toàn câu hỏi vào ý rỗng (bịa nội dung
    // sai vị trí). Ý không có chữ thì để rỗng trung thực; ảnh của ý vẫn còn.
    return '';
  }

  return clean;
}

/**
 * THUẬT TOÁN CHUẨN HÓA 4 PHƯƠNG ÁN A, B, C, D CHO PHẦN I
 * - Xử lý triệt để câu hỏi và đáp án dính chùm, dài không tách biệt nhau
 * - TUYỆT ĐỐI KHÔNG TỰ BỊA ĐÁP ÁN: Chỉ lấy đáp án được giáo viên đánh dấu (gạch chân, tô đỏ, dấu *, hoặc ghi Đáp án: X). Nếu thiếu thì giữ nguyên trạng thái chưa chọn để báo giáo viên bổ sung!
 */
export function enforceStrictFourOptionsPart1(
  question: ExamQuestion,
  questionRuns: ParsedRun[] = []
): ExamQuestion {
  if (question.part !== 'PART_1') return question;

  const existingOpts = question.options || [];
  const rawJoinedRuns = questionRuns.map((r) => r.text).join('');
  const labels: ('A' | 'B' | 'C' | 'D')[] = ['A', 'B', 'C', 'D'];

  // Kiểm tra xem câu hỏi đã có đủ 4 phương án A, B, C, D tách biệt sạch sẽ chưa
  const stemHasClumpedFour = Boolean(
    findOrderedFourMarkers(question.stemText, ['A', 'B', 'C', 'D'], true)
  );
  const anyOptionHasClumpedNext = existingOpts.some((o) =>
    /(?:\t+|\s{2,}|[.;?!]\s*)[*#]?\s*[B-D]\s*[.:)]\s+\S/.test(o.text)
  );

  let finalStem = question.stemText.trim();
  let finalOptions: OptionPart1[] = [];

  if (
    (questionRuns.length === 0 && existingOpts.length === 4) ||
    (existingOpts.length === 4 &&
      existingOpts.every((o) => o.text.trim().length > 0 && !/^[.\-_:,;?!]+$/.test(o.text.trim())) &&
      !stemHasClumpedFour &&
      !anyOptionHasClumpedNext)
  ) {
    finalOptions = existingOpts.map((o, idx) => {
      const lbl = labels[idx];
      let cleanText = o.text.trim();
      let explicitCorrect = false;
      if (/^[*#]\s*/.test(cleanText)) {
        explicitCorrect = true;
        cleanText = cleanText.replace(/^[*#]\s*/, '').trim();
      }
      if (/(?:\[Đúng\]|\(Đúng\)|\(Đ\)|\[Đ\])$/i.test(cleanText)) {
        explicitCorrect = true;
        cleanText = cleanText.replace(/(?:\[Đúng\]|\(Đúng\)|\(Đ\)|\[Đ\])$/i, '').trim();
      }
      const isCorrect =
        questionRuns.length === 0 && !explicitCorrect
          ? Boolean(o.isCorrect)
          : Boolean(o.isCorrect || o.isUnderline || o.isRed || explicitCorrect);
      const isUnderline = isCorrect ? Boolean(o.isUnderline || explicitCorrect || isCorrect) : false;
      const isRed = isCorrect ? Boolean(o.isRed || explicitCorrect || isCorrect) : false;
      const safeText =
        questionRuns.length === 0
          ? cleanText
          : sanitizeAndEnforceNonEmptyOptionText(cleanText, lbl, idx, finalStem, questionRuns);
      return {
        ...o,
        id: o.id || `${question.id}-opt-${lbl}-${idx}`,
        originalLabel: lbl,
        currentLabel: o.currentLabel || lbl,
        text: safeText,
        isUnderline,
        isRed,
        isCorrect,
      };
    });
  } else {
    // Ghép toàn bộ văn bản của câu hỏi (cả stemText và các phương án đang có) để tách dính chùm
    const combinedText = [
      question.stemText,
      ...existingOpts.map(
        (o) => `${o.isCorrect || o.isUnderline || o.isRed ? '*' : ''}${o.originalLabel}. ${o.text}`
      ),
    ]
      .filter(Boolean)
      .join(' ');

    const orderedFour =
      findOrderedFourMarkers(combinedText, ['A', 'B', 'C', 'D'], true) ||
      findOrderedFourMarkers(combinedText, ['A', 'B', 'C', 'D'], false);

    if (orderedFour) {
      const [mA, mB, mC, mD] = orderedFour;
      const extractedStem = combinedText.slice(0, mA.markerStart).trim();
      if (extractedStem) {
        // Nếu câu hỏi đã có ảnh đính kèm (công thức/hình đã khôi phục dạng
        // ảnh), khoảng trắng kép trong thân nhiều khả năng chính là vị trí
        // của ảnh đó — không chèn [MẤT CÔNG THỨC] oan vào thân câu
        const hasRecoveredImages =
          (question.images?.length || 0) > 0 ||
          existingOpts.some((o) => (o.images?.length || 0) > 0);
        finalStem = hasRecoveredImages
          ? extractedStem.replace(/[ \t]{2,}/g, ' ')
          : healHollowedContextGaps(extractedStem);
      }

      const rawSegments: {
        label: 'A' | 'B' | 'C' | 'D';
        text: string;
        fullSeg: string;
        start: number;
        starred: boolean;
      }[] = [
        {
          label: 'A',
          text: combinedText.slice(mA.contentStart, mB.markerStart).trim(),
          fullSeg: combinedText.slice(mA.markerStart, mB.markerStart),
          start: mA.markerStart,
          starred: mA.isStarred,
        },
        {
          label: 'B',
          text: combinedText.slice(mB.contentStart, mC.markerStart).trim(),
          fullSeg: combinedText.slice(mB.markerStart, mC.markerStart),
          start: mB.markerStart,
          starred: mB.isStarred,
        },
        {
          label: 'C',
          text: combinedText.slice(mC.contentStart, mD.markerStart).trim(),
          fullSeg: combinedText.slice(mC.markerStart, mD.markerStart),
          start: mC.markerStart,
          starred: mC.isStarred,
        },
        {
          label: 'D',
          text: combinedText.slice(mD.contentStart).trim(),
          fullSeg: combinedText.slice(mD.markerStart),
          start: mD.markerStart,
          starred: mD.isStarred,
        },
      ];

      finalOptions = rawSegments.map((seg, idx) => {
        const prevOpt = existingOpts.find((o) => o.originalLabel === seg.label);
        const hl =
          questionRuns.length > 0
            ? checkRangeHighlight(questionRuns, rawJoinedRuns, seg.text, seg.start, seg.fullSeg)
            : { isUnderline: false, isRed: false };

        let cleanOptText = seg.text;
        let explicitCorrect = seg.starred;
        if (/(?:\[Đúng\]|\(Đúng\)|\(Đ\)|\[Đ\])$/i.test(cleanOptText)) {
          explicitCorrect = true;
          cleanOptText = cleanOptText.replace(/(?:\[Đúng\]|\(Đúng\)|\(Đ\)|\[Đ\])$/i, '').trim();
        }

        const isUnderline = Boolean(prevOpt?.isUnderline || hl.isUnderline || explicitCorrect);
        const isRed = Boolean(prevOpt?.isRed || hl.isRed || explicitCorrect);
        const isCorrect = Boolean(prevOpt?.isCorrect || isUnderline || isRed || explicitCorrect);
        const safeText = sanitizeAndEnforceNonEmptyOptionText(cleanOptText, seg.label, idx, finalStem, questionRuns);

        return {
          id: `${question.id}-opt-${seg.label}-${idx}`,
          originalLabel: seg.label,
          currentLabel: seg.label,
          text: safeText,
          images: prevOpt?.images,
          inlineImages: prevOpt?.inlineImages,
          isUnderline,
          isRed,
          isCorrect,
        };
      });
    } else {
      // Tách thêm các phương án bị gộp trong từng option hiện có
      const expandedPool: {
        text: string;
        isCorrect: boolean;
        isUnderline: boolean;
        isRed: boolean;
        inlineImages?: InlineImagePlacement[];
      }[] = [];
      for (const opt of existingOpts) {
        const subParts = opt.text
          .split(/(?:\t+|\s{3,}|\n+|(?<=[.;])\s*(?=[A-D]\s*[.:)]))/g)
          .map((s) => s.replace(/^[*#]?\s*[A-D]\s*[.:)]\s*/i, '').trim())
          .filter(Boolean);

        if (subParts.length > 1) {
          subParts.forEach((sp, idx) => {
            expandedPool.push({
              text: sp,
              isCorrect: idx === 0 ? opt.isCorrect : false,
              isUnderline: idx === 0 ? opt.isUnderline : false,
              isRed: idx === 0 ? opt.isRed : false,
              inlineImages: idx === 0 ? opt.inlineImages : undefined,
            });
          });
        } else {
          expandedPool.push({
            text: opt.text.trim(),
            isCorrect: opt.isCorrect,
            isUnderline: opt.isUnderline,
            isRed: opt.isRed,
            inlineImages: opt.inlineImages,
          });
        }
      }

      finalOptions = labels.map((lbl, idx) => {
        const item = expandedPool[idx];
        const prevOpt = existingOpts[idx];
        const rawT = item ? item.text : '';
        const isUnderline = Boolean(item?.isUnderline || prevOpt?.isUnderline);
        const isRed = Boolean(item?.isRed || prevOpt?.isRed);
        const isCorrect = Boolean(item?.isCorrect || prevOpt?.isCorrect);
        const safeText = sanitizeAndEnforceNonEmptyOptionText(rawT, lbl, idx, finalStem, questionRuns);

        return {
          id: `${question.id}-opt-${lbl}-${idx}`,
          originalLabel: lbl,
          currentLabel: lbl,
          text: safeText,
          images: prevOpt?.images,
          inlineImages: item?.inlineImages || prevOpt?.inlineImages,
          isUnderline,
          isRed,
          isCorrect,
        };
      });
    }
  }

  // Chỉ áp dụng đáp án nếu giáo viên có ghi rõ "Đáp án: A/B/C/D" trong câu hỏi; TUYỆT ĐỐI KHÔNG tự bịa đáp án A!
  const correctList = finalOptions.filter((o) => o.isCorrect);
  if (correctList.length === 0 && finalOptions.length === 4) {
    const keyInStem = finalStem.match(/(?:Đáp\s*án|ĐS|Chọn(?:\s+đáp\s+án)?)\s*[:=]\s*([A-D])\b/i);
    if (keyInStem) {
      const targetLabel = keyInStem[1].toUpperCase() as 'A' | 'B' | 'C' | 'D';
      finalStem = finalStem.replace(keyInStem[0], '').trim();
      finalOptions = finalOptions.map((o) =>
        o.originalLabel === targetLabel
          ? { ...o, isCorrect: true, isUnderline: true, isRed: true }
          : o
      );
    }
  }

  return {
    ...question,
    stemText: finalStem || `Nội dung câu hỏi ${question.displayIndex}:`,
    options: finalOptions,
    computedLayout: computeAutoLayoutForOptions(finalOptions),
  };
}

/**
 * THUẬT TOÁN CHUẨN HÓA ĐÚNG 4 LỆNH HỎI a), b), c), d) CHO PHẦN II (ĐÚNG / SAI)
 * - Xử lý triệt để các ý a), b), c), d) viết liền nhau trên 1 dòng hoặc dính chùm vào thân câu hỏi
 * - TUYỆT ĐỐI KHÔNG BỊA ĐÁP ÁN: Chỉ nhận diện trạng thái Đúng/Sai từ giáo viên đưa lên (gạch chân, tô đỏ, *, (Đ)/(S), Đáp án: Đ-S-Đ-S)
 */
export function enforceStrictFourSubItemsPart2(
  question: ExamQuestion,
  questionRuns: ParsedRun[] = []
): ExamQuestion {
  if (question.part !== 'PART_2') return question;

  const existingSubs = question.subItems || [];
  const rawJoinedRuns = questionRuns.map((r) => r.text).join('');
  const labels: ('a' | 'b' | 'c' | 'd')[] = ['a', 'b', 'c', 'd'];

  const stemHasClumpedFour = Boolean(
    findOrderedFourMarkers(question.stemText, ['a', 'b', 'c', 'd'], true)
  );
  const anySubHasClumpedNext = existingSubs.some((s) =>
    /(?:\t+|\s{2,}|[.;?!]\s*)[*#]?\s*[b-d]\s*[).:]\s+\S/.test(s.text)
  );

  // Như Phần I: câu hỏi đã có ảnh khôi phục thì không vá khoảng trống oan
  const p2HasRecoveredImages =
    (question.images?.length || 0) > 0 ||
    existingSubs.some((s) => (s.images?.length || 0) > 0);
  let finalStem = p2HasRecoveredImages
    ? question.stemText.trim().replace(/[ \t]{2,}/g, ' ')
    : healHollowedContextGaps(question.stemText.trim());
  let finalSubs: SubItemPart2[] = [];

  if (
    (questionRuns.length === 0 && existingSubs.length === 4) ||
    (existingSubs.length === 4 &&
      existingSubs.every((s) => s.text.trim().length > 0 && !/^[.\-_:,;?!]+$/.test(s.text.trim())) &&
      !stemHasClumpedFour &&
      !anySubHasClumpedNext)
  ) {
    finalSubs = existingSubs.map((s, idx) => {
      const lbl = labels[idx];
      let cleanSubText = s.text.trim();
      let explicitTrue: boolean | null = null;
      if (/^[*#]\s*/.test(cleanSubText)) {
        explicitTrue = true;
        cleanSubText = cleanSubText.replace(/^[*#]\s*/, '').trim();
      }
      if (/(?:(?:\(|\[)\s*|[-–—:→]\s*)(?:Đ|Đúng|True)\s*(?:\)|\])?\.?$/i.test(cleanSubText)) {
        explicitTrue = true;
        cleanSubText = cleanSubText
          .replace(/(?:(?:\(|\[)\s*|[-–—:→]\s*)(?:Đ|Đúng|True)\s*(?:\)|\])?\.?$/i, '')
          .trim();
      } else if (/(?:(?:\(|\[)\s*|[-–—:→]\s*)(?:S|Sai|False)\s*(?:\)|\])?\.?$/i.test(cleanSubText)) {
        explicitTrue = false;
        cleanSubText = cleanSubText
          .replace(/(?:(?:\(|\[)\s*|[-–—:→]\s*)(?:S|Sai|False)\s*(?:\)|\])?\.?$/i, '')
          .trim();
      }
      const isTrue =
        explicitTrue !== null
          ? explicitTrue
          : questionRuns.length === 0
          ? Boolean(s.isTrue)
          : Boolean(s.isTrue || s.isUnderline || s.isRed);
      const isUnderline = isTrue ? Boolean(s.isUnderline || explicitTrue === true || isTrue) : false;
      const isRed = isTrue ? Boolean(s.isRed || explicitTrue === true || isTrue) : false;
      const safeText =
        questionRuns.length === 0
          ? cleanSubText
          : sanitizeAndEnforceNonEmptySubItemText(cleanSubText, lbl, idx, finalStem, questionRuns);

      return {
        ...s,
        id: s.id || `${question.id}-sub-${lbl}-${idx}`,
        originalLabel: lbl,
        currentLabel: s.currentLabel || lbl,
        text: safeText,
        isUnderline,
        isRed,
        isTrue,
        // Ý được coi là có dấu hiệu tường minh khi: có dấu (Đ)/(S)/* trong
        // chính văn bản ý, hoặc trạng thái Đúng của nó vốn đến từ một dấu hiệu
        // (gạch chân/tô đỏ/dấu sao) — giá trị isTrue=true không thể tự sinh ra
        // nếu không có dấu hiệu nào trong đề gốc.
        isTrueExplicit:
          explicitTrue !== null ? true : Boolean(s.isTrueExplicit) || isTrue,
      };
    });
  } else {
    const combinedText = [
      question.stemText,
      ...existingSubs.map(
        (s) => `${s.isTrue || s.isUnderline || s.isRed ? '*' : ''}${s.originalLabel}) ${s.text}`
      ),
    ]
      .filter(Boolean)
      .join(' ');

    const orderedFour =
      findOrderedFourMarkers(combinedText, ['a', 'b', 'c', 'd'], true) ||
      findOrderedFourMarkers(combinedText, ['a', 'b', 'c', 'd'], false);

    if (orderedFour) {
      const [mA, mB, mC, mD] = orderedFour;
      const extractedStem = combinedText.slice(0, mA.markerStart).trim();
      if (extractedStem) {
        // Câu hỏi đã có ảnh khôi phục: khoảng trắng kép là vị trí của ảnh,
        // không chèn [MẤT CÔNG THỨC] oan (dùng lại cờ đã tính ở đầu hàm)
        finalStem = p2HasRecoveredImages
          ? extractedStem.replace(/[ \t]{2,}/g, ' ')
          : healHollowedContextGaps(extractedStem);
      }

      const rawSegments: {
        label: 'a' | 'b' | 'c' | 'd';
        text: string;
        fullSeg: string;
        start: number;
        starred: boolean;
      }[] = [
        {
          label: 'a',
          text: combinedText.slice(mA.contentStart, mB.markerStart).trim(),
          fullSeg: combinedText.slice(mA.markerStart, mB.markerStart),
          start: mA.markerStart,
          starred: mA.isStarred,
        },
        {
          label: 'b',
          text: combinedText.slice(mB.contentStart, mC.markerStart).trim(),
          fullSeg: combinedText.slice(mB.markerStart, mC.markerStart),
          start: mB.markerStart,
          starred: mB.isStarred,
        },
        {
          label: 'c',
          text: combinedText.slice(mC.contentStart, mD.markerStart).trim(),
          fullSeg: combinedText.slice(mC.markerStart, mD.markerStart),
          start: mC.markerStart,
          starred: mC.isStarred,
        },
        {
          label: 'd',
          text: combinedText.slice(mD.contentStart).trim(),
          fullSeg: combinedText.slice(mD.markerStart),
          start: mD.markerStart,
          starred: mD.isStarred,
        },
      ];

      finalSubs = rawSegments.map((seg, idx) => {
        const prevSub = existingSubs.find((s) => s.originalLabel === seg.label);
        const hl =
          questionRuns.length > 0
            ? checkRangeHighlight(questionRuns, rawJoinedRuns, seg.text, seg.start, seg.fullSeg)
            : { isUnderline: false, isRed: false };

        let cleanSubText = seg.text;
        let explicitTrue: boolean | null = seg.starred ? true : null;

        if (/(?:(?:\(|\[)\s*|[-–—:→]\s*)(?:Đ|Đúng|True)\s*(?:\)|\])?\.?$/i.test(cleanSubText)) {
          explicitTrue = true;
          cleanSubText = cleanSubText
            .replace(/(?:(?:\(|\[)\s*|[-–—:→]\s*)(?:Đ|Đúng|True)\s*(?:\)|\])?\.?$/i, '')
            .trim();
        } else if (/(?:(?:\(|\[)\s*|[-–—:→]\s*)(?:S|Sai|False)\s*(?:\)|\])?\.?$/i.test(cleanSubText)) {
          explicitTrue = false;
          cleanSubText = cleanSubText
            .replace(/(?:(?:\(|\[)\s*|[-–—:→]\s*)(?:S|Sai|False)\s*(?:\)|\])?\.?$/i, '')
            .trim();
        }

        const isTrue =
          explicitTrue !== null
            ? explicitTrue
            : Boolean(prevSub?.isTrue || prevSub?.isUnderline || prevSub?.isRed || hl.isUnderline || hl.isRed);
        const isUnderline = isTrue
          ? Boolean(prevSub?.isUnderline || hl.isUnderline || explicitTrue === true || isTrue)
          : false;
        const isRed = isTrue
          ? Boolean(prevSub?.isRed || hl.isRed || explicitTrue === true || isTrue)
          : false;
        const safeText = sanitizeAndEnforceNonEmptySubItemText(cleanSubText, seg.label, idx, finalStem, questionRuns);

        return {
          id: `${question.id}-sub-${seg.label}-${idx}`,
          originalLabel: seg.label,
          currentLabel: seg.label,
          text: safeText,
          images: prevSub?.images,
          inlineImages: prevSub?.inlineImages,
          isUnderline,
          isRed,
          isTrue,
          isTrueExplicit:
            explicitTrue !== null ? true : Boolean(prevSub?.isTrueExplicit) || isTrue,
        };
      });
    } else {
      const expandedPool: {
        text: string;
        isTrue: boolean;
        isUnderline: boolean;
        isRed: boolean;
        isTrueExplicit: boolean;
        inlineImages?: InlineImagePlacement[];
      }[] = [];

      for (const sub of existingSubs) {
        const subParts = sub.text
          .split(/(?:\t+|\n+|(?<=[.;])\s*(?=[a-d]\s*[).:]))/gi)
          .map((s) => s.replace(/^[*#]?\s*[a-d]\s*[).:]\s*/i, '').trim())
          .filter(Boolean);

        if (subParts.length > 1) {
          subParts.forEach((sp, spIdx) => {
            expandedPool.push({
              text: sp,
              isTrue: sub.isTrue,
              isUnderline: sub.isUnderline,
              isRed: sub.isRed,
              isTrueExplicit: Boolean(sub.isTrueExplicit) || sub.isTrue,
              inlineImages: spIdx === 0 ? sub.inlineImages : undefined,
            });
          });
        } else {
          expandedPool.push({
            text: sub.text.trim(),
            isTrue: sub.isTrue,
            isUnderline: sub.isUnderline,
            isRed: sub.isRed,
            isTrueExplicit: Boolean(sub.isTrueExplicit) || sub.isTrue,
            inlineImages: sub.inlineImages,
          });
        }
      }

      finalSubs = labels.map((lbl, idx) => {
        const item = expandedPool[idx];
        // Nhãn đáp án cuối ý ([Đúng]/[Sai], (Đ)/(S), [đúng]/[sai]...): nhận làm
        // đáp án của ý và cắt khỏi thân câu — tuyệt đối không để lộ trong đề học sinh.
        let rawT = item ? item.text.trim() : '';
        let explicitTrue: boolean | null = null;
        if (/(?:(?:\(|\[)\s*|[-–—:→]\s*)(?:Đ|Đúng|True)\s*(?:\)|\])?\.?$/i.test(rawT)) {
          explicitTrue = true;
          rawT = rawT
            .replace(/(?:(?:\(|\[)\s*|[-–—:→]\s*)(?:Đ|Đúng|True)\s*(?:\)|\])?\.?$/i, '')
            .trim();
        } else if (/(?:(?:\(|\[)\s*|[-–—:→]\s*)(?:S|Sai|False)\s*(?:\)|\])?\.?$/i.test(rawT)) {
          explicitTrue = false;
          rawT = rawT
            .replace(/(?:(?:\(|\[)\s*|[-–—:→]\s*)(?:S|Sai|False)\s*(?:\)|\])?\.?$/i, '')
            .trim();
        }
        const safeText = sanitizeAndEnforceNonEmptySubItemText(rawT, lbl, idx, finalStem, questionRuns);
        const isTrue =
          explicitTrue !== null ? explicitTrue : item ? Boolean(item.isTrue) : false;
        return {
          id: `${question.id}-sub-${lbl}-${idx}`,
          originalLabel: lbl,
          currentLabel: lbl,
          text: safeText,
          images: existingSubs[idx]?.images,
          inlineImages: item?.inlineImages || existingSubs[idx]?.inlineImages,
          isUnderline: isTrue ? Boolean(item?.isUnderline || explicitTrue === true) : false,
          isRed: isTrue ? Boolean(item?.isRed || explicitTrue === true) : false,
          isTrue,
          isTrueExplicit:
            explicitTrue !== null ? true : item ? Boolean(item.isTrueExplicit) : false,
        };
      });
    }
  }

  return {
    ...question,
    stemText:
      finalStem ||
      `Nội dung câu hỏi ${question.displayIndex}:`,
    subItems: finalSubs,
  };
}

/**
 * Chuẩn hóa toàn bộ danh sách câu hỏi kèm Auto-Healing (Toán - Lý - Hóa - Sinh):
 * - Đảm bảo câu hỏi ở Phần I tách đủ 4 đáp án (A, B, C, D) và Phần II tách đủ 4 ý (a, b, c, d)
 * - Tự động hàn gắn công thức gãy, chuẩn hóa Hóa học (H2SO4, Ca(OH)2, Cu2+, SO42-), Sinh học (AB/ab -> \frac{AB}{ab}, XAXa -> X^A X^a), Vật lý (\vec{v}, \Omega, \mu)
 * - TUYỆT ĐỐI KHÔNG tự bịa đáp án cho bất kỳ phần nào!
 */
export function normalizeAllQuestionsStrictFourOptions(
  questions: ExamQuestion[],
  resetPerPart = true
): ExamQuestion[] {
  // Lọc bỏ triệt để mọi câu hỏi giả (phantom question) do tiêu đề "PHẦN I/II/III/IV" hoặc "Tự luận" hoặc câu dẫn làm bài bị lọt vào
  const validQuestions = questions.filter((q) => {
    const rawStem = (q.stemText || '').trim();
    if (isExamInstructionLine(rawStem)) {
      return false;
    }
    const isBareSectionStem =
      /^(?:[*#•+\-–—\s])*(?:(?:Câu(?:\s+hỏi|\s+số)?|Bài(?:\s+tập)?|Question|Cau)\s*\d+\s*[.:\-–—)]*\s*)?(?:(?:[IVX]+|\d+|[A-D])\s*[.:\-–—)]\s*)?(?:PHẦN\s*(?:IV|III|II|I|4|3|2|1|[A-D])|TỰ\s*LUẬN|TU\s*LUAN)\s*[.:\-–—)]*$/i.test(
        rawStem
      );
    if (isBareSectionStem) {
      const hasAnyOptionText = (q.options || []).some((o) => (o.text || '').trim().length > 0);
      const hasAnySubText = (q.subItems || []).some((s) => (s.text || '').trim().length > 0);
      if (!hasAnyOptionText && !hasAnySubText && !q.hasImage) {
        return false;
      }
    }
    return true;
  });

  const cleaned = validQuestions.map((q) => {
    const strippedStem = stripLeadingExamInstructionFromStem(q.stemText || '');
    const healedStem = autoHealScientificAndStemText(strippedStem);
    const healedQ: ExamQuestion = {
      ...q,
      stemText: healedStem,
      hasFormula:
        Boolean(q.hasFormula) ||
        /\$[^$]+\$|\\(?:frac|sqrt|vec|overrightarrow|xrightarrow|xrightleftharpoons|int|sum|lim)/.test(
          healedStem
        ),
    };

    if (healedQ.part === 'PART_1') {
      const normalizedP1 = enforceStrictFourOptionsPart1(healedQ);
      return {
        ...normalizedP1,
        options: (normalizedP1.options || []).map((opt) => ({
          ...opt,
          text: autoHealScientificAndStemText(opt.text || ''),
        })),
      };
    }
    if (healedQ.part === 'PART_2') {
      const normalizedP2 = enforceStrictFourSubItemsPart2(healedQ);
      return {
        ...normalizedP2,
        subItems: (normalizedP2.subItems || []).map((sub) => ({
          ...sub,
          text: autoHealScientificAndStemText(sub.text || ''),
        })),
      };
    }
    if (healedQ.part === 'PART_3') {
      return {
        ...healedQ,
        shortAnswer: (healedQ.shortAnswer || '').trim(),
        shortAnswerDetectedBy: (healedQ.shortAnswer || '').trim()
          ? healedQ.shortAnswerDetectedBy || 'MANUAL'
          : 'NONE',
      };
    }
    return healedQ;
  });

  const numbered = recalculateQuestionNumbering(cleaned, resetPerPart);
  return assignDeterministicImageTagsToQuestions(numbered);
}

/**
 * ENGINE 2.1b: Giải mã stream nhị phân MathType OLE / MTEF trong word/embeddings/*.bin
 * Chỉ chấp nhận luồng "TeX Input Language" mà MathType nhúng khi giáo viên bật
 * translator TeX: quét dấu ngoặc cân bằng ngay sau marker và kiểm chứng ứng viên
 * là văn bản TeX sạch, in được (cùng thuật toán đã kiểm chứng trên trang kiểm tra
 * online: 68/122 object MathType của đề thật khôi phục được LaTeX nguyên vẹn).
 * TUYỆT ĐỐI không dùng regex "mò mảnh" trên nhị phân OLE nữa: mảnh vỡ nhị phân
 * (ký tự rác kiểu "Lu@", "AppsMFCC", "Design Science…") không bao giờ được lọt
 * vào nội dung câu hỏi. Object không có luồng TeX sẽ đi đường ảnh WMF→SVG.
 */
function extractLatexFromMathTypeOleBytes(bytes: Uint8Array): string {
  if (!bytes || bytes.length < 32) return '';
  try {
    return extractMathTypeTex(bytes) || '';
  } catch {
    // Bỏ qua nếu không giải mã được text từ OLE binary
    return '';
  }
}

async function loadOleEmbeddingsMap(zip: JSZip): Promise<Map<string, string>> {
  const oleMap = new Map<string, string>();
  const relsFile = zip.file('word/_rels/document.xml.rels');
  if (!relsFile) return oleMap;

  try {
    const relsXml = await relsFile.async('string');
    const parser = new DOMParser();
    const relsDoc = parser.parseFromString(relsXml, 'application/xml');
    const relNodes = relsDoc.getElementsByTagName('Relationship');

    for (let i = 0; i < relNodes.length; i++) {
      const rel = relNodes[i];
      const id = rel.getAttribute('Id');
      const target = rel.getAttribute('Target');
      const type = rel.getAttribute('Type') || '';

      if (
        id &&
        target &&
        (type.includes('oleObject') ||
          type.includes('package') ||
          /embeddings\/.*\.bin$/i.test(target))
      ) {
        let zipPath = target;
        if (target.startsWith('../')) {
          zipPath = target.replace(/^\.\.\//, '');
        } else if (!target.startsWith('word/')) {
          zipPath = `word/${target}`;
        }
        const binFile = zip.file(zipPath);
        if (binFile) {
          const uint8 = await binFile.async('uint8array');
          const extractedLatex = extractLatexFromMathTypeOleBytes(uint8);
          if (extractedLatex) {
            oleMap.set(id, extractedLatex);
          }
        }
      }
    }
  } catch {
    // Bỏ qua nếu không có embeddings
  }

  return oleMap;
}

/**
 * Đọc toàn bộ quan hệ media từ word/_rels/document.xml.rels (và quét dự phòng mọi tệp trong word/media/*)
 * Hỗ trợ đầy đủ các định dạng ảnh: png, jpg, jpeg, jfif, gif, bmp, webp, svg, emf, wmf, tif, tiff
 */
async function loadMediaRelationships(
  zip: JSZip
): Promise<Map<string, { dataUrl: string; fileName: string }>> {
  const mediaMap = new Map<string, { dataUrl: string; fileName: string }>();

  const findZipFileFlexible = (rawTarget: string): JSZip.JSZipObject | null => {
    let cleaned = rawTarget.trim().replace(/\\/g, '/');
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      // Giữ nguyên nếu không phải chuỗi URI encoded
    }
    cleaned = cleaned.replace(/^\/+/, '');
    const candidates: string[] = [];
    if (cleaned.startsWith('../')) {
      candidates.push(cleaned.replace(/^(?:\.\.\/)+/, ''));
      candidates.push(`word/${cleaned.replace(/^(?:\.\.\/)+/, '')}`);
    } else if (cleaned.startsWith('word/')) {
      candidates.push(cleaned);
      candidates.push(cleaned.replace(/^word\//, ''));
    } else {
      candidates.push(`word/${cleaned}`);
      candidates.push(cleaned);
    }

    for (const c of candidates) {
      const f = zip.file(c);
      if (f) return f;
    }

    const lowerCandidates = new Set(candidates.map((c) => c.toLowerCase()));
    const baseNameLower = (cleaned.split('/').pop() || '').toLowerCase();
    let fallbackByBaseName: JSZip.JSZipObject | null = null;
    for (const [pathKey, zipObj] of Object.entries(zip.files)) {
      if (zipObj.dir) continue;
      const normKey = pathKey.replace(/\\/g, '/').toLowerCase();
      if (lowerCandidates.has(normKey)) {
        return zipObj;
      }
      if (
        baseNameLower &&
        (normKey === `word/media/${baseNameLower}` || normKey.endsWith(`/${baseNameLower}`))
      ) {
        fallbackByBaseName = zipObj;
      }
    }
    return fallbackByBaseName;
  };

  const loadSingleMediaEntry = async (id: string, target: string) => {
    if (!id || !target || mediaMap.has(id)) return;
    const mediaFile = findZipFileFlexible(target);
    if (!mediaFile) return;

    const rawFileName = mediaFile.name.split('/').pop() || 'image.png';
    const ext = rawFileName.split('.').pop()?.toLowerCase() || 'png';

    if (ext === 'wmf') {
      const uint8 = await mediaFile.async('uint8array');
      // ENGINE 2.1c: Ảnh xem trước WMF của MathType là metafile vector thuần mà
      // trình duyệt không hiển thị được. Chuyển thẳng sang SVG bằng bộ chuyển
      // tập con (ExtTextOut theo từng glyph, nét phân số/căn, font Symbol) —
      // cùng bộ chuyển đã kiểm chứng trên trang kiểm tra online (121/122 WMF
      // của đề thật chuyển thành công). Không còn đường "đoán chữ trong WMF".
      const conv = convertWmfToSvg(uint8);
      if (conv) {
        const svgBytes = new TextEncoder().encode(conv.svg);
        let binary = '';
        const CHUNK = 0x8000;
        for (let i = 0; i < svgBytes.length; i += CHUNK) {
          binary += String.fromCharCode(...svgBytes.subarray(i, i + CHUNK));
        }
        mediaMap.set(id, {
          dataUrl: `data:image/svg+xml;base64,${btoa(binary)}`,
          fileName: rawFileName.replace(/\.wmf$/i, '.svg'),
        });
        return;
      }
      // WMF không chuyển được sang SVG: lùi về bộ chữa ảnh (bitmap nhúng nếu có,
      // nếu không thì khung báo trung thực — tuyệt đối không in chữ rác lên ảnh)
      const healedPngDataUrl =
        await defaultDocxAutoHealEngine.convertMetafileBytesToPngDataUrl(
          uint8,
          rawFileName
        );
      mediaMap.set(id, {
        dataUrl: healedPngDataUrl,
        fileName: rawFileName.replace(/\.wmf$/i, '.png'),
      });
    } else if (ext === 'emf') {
      const uint8 = await mediaFile.async('uint8array');
      const healedPngDataUrl =
        await defaultDocxAutoHealEngine.convertMetafileBytesToPngDataUrl(
          uint8,
          rawFileName
        );
      mediaMap.set(id, {
        dataUrl: healedPngDataUrl,
        fileName: rawFileName.replace(/\.emf$/i, '.png'),
      });
    } else {
      let mime = 'image/png';
      if (ext === 'jpg' || ext === 'jpeg' || ext === 'jfif') mime = 'image/jpeg';
      else if (ext === 'gif') mime = 'image/gif';
      else if (ext === 'bmp') mime = 'image/bmp';
      else if (ext === 'webp') mime = 'image/webp';
      else if (ext === 'svg') mime = 'image/svg+xml';
      else if (ext === 'tif' || ext === 'tiff') mime = 'image/tiff';

      const base64 = await mediaFile.async('base64');
      const dataUrl = `data:${mime};base64,${base64}`;
      mediaMap.set(id, {
        dataUrl,
        fileName: rawFileName,
      });
    }
  };

  const loadChartEntry = async (id: string, target: string) => {
    if (!id || !target || mediaMap.has(id)) return;
    const chartFile = findZipFileFlexible(target);
    if (!chartFile) return;
    try {
      const chartXml = await chartFile.async('string');
      const dataUrl = renderWordChartToSvgDataUrl(chartXml);
      if (dataUrl) {
        const base = (chartFile.name.split('/').pop() || 'chart.xml').replace(
          /\.xml$/i,
          '.svg'
        );
        mediaMap.set(id, { dataUrl, fileName: base });
      }
    } catch {
      // Biểu đồ hỏng/không đọc được: bỏ qua, không chặn đọc cả đề
    }
  };

  // Tìm tất cả các tệp .rels của document (hỗ trợ cả document.xml.rels, document2.xml.rels...)
  const relsFiles = zip.file(/^word\/_rels\/document.*\.xml\.rels$/i);
  const primaryRels = zip.file('word/_rels/document.xml.rels');
  const allRelsToRead =
    relsFiles.length > 0 ? relsFiles : primaryRels ? [primaryRels] : [];

  for (const relsFile of allRelsToRead) {
    const relsXml = await relsFile.async('string');
    const parser = new DOMParser();
    const relsDoc = parser.parseFromString(relsXml, 'application/xml');
    const relNodes = relsDoc.getElementsByTagName('*');

    for (let i = 0; i < relNodes.length; i++) {
      const rel = relNodes[i];
      const local = (rel.localName || rel.nodeName.replace(/^.*:/, '')).toLowerCase();
      if (local !== 'relationship') continue;

      const id = rel.getAttribute('Id') || rel.getAttribute('id') || '';
      const target = rel.getAttribute('Target') || rel.getAttribute('target') || '';
      const type = (rel.getAttribute('Type') || rel.getAttribute('type') || '').toLowerCase();

      if (
        id &&
        target &&
        (type.includes('image') ||
          type.includes('svg') ||
          /\.(png|jpe?g|jfif|gif|bmp|webp|svg|emf|wmf|tiff?)$/i.test(target) ||
          /media\//i.test(target))
      ) {
        await loadSingleMediaEntry(id, target);
      } else if (
        id &&
        target &&
        (type.includes('/chart') || /charts\/chart\d+\.xml$/i.test(target))
      ) {
        // Biểu đồ Word gốc (Insert > Chart): không phải ảnh, dữ liệu nằm ở
        // word/charts/chartN.xml — vẽ lại thành SVG từ dữ liệu cache và đưa
        // vào mediaMap dưới cùng rId để biểu đồ đi theo đúng câu hỏi.
        await loadChartEntry(id, target);
      }
    }

    // Dự phòng bằng Regex nếu XML của .rels có lỗi cú pháp namespace
    const relTagRegex = /<(?:\w+:)?Relationship\b([^>]+)\/?>/gi;
    let rm: RegExpExecArray | null;
    while ((rm = relTagRegex.exec(relsXml)) !== null) {
      const attrs = rm[1];
      const idM = attrs.match(/\bId\s*=\s*["']([^"']+)["']/i);
      const targetM = attrs.match(/\bTarget\s*=\s*["']([^"']+)["']/i);
      const typeM = attrs.match(/\bType\s*=\s*["']([^"']+)["']/i);
      const id = idM ? idM[1] : '';
      const target = targetM ? targetM[1] : '';
      const type = typeM ? typeM[1].toLowerCase() : '';
      if (
        id &&
        target &&
        !mediaMap.has(id) &&
        (type.includes('image') ||
          type.includes('svg') ||
          /\.(png|jpe?g|jfif|gif|bmp|webp|svg|emf|wmf|tiff?)$/i.test(target) ||
          /media\//i.test(target))
      ) {
        await loadSingleMediaEntry(id, target);
      } else if (
        id &&
        target &&
        !mediaMap.has(id) &&
        (type.includes('/chart') || /charts\/chart\d+\.xml$/i.test(target))
      ) {
        await loadChartEntry(id, target);
      }
    }
  }

  return mediaMap;
}

/**
 * Kiểm tra nhanh xem một dòng văn bản có phải là tiêu đề hành chính đầu trang đề thi hay không
 * LƯU Ý QUAN TRỌNG: Nếu chuỗi rỗng (!clean), trả về false để KHÔNG bao giờ bỏ qua các đoạn văn chỉ chứa hình ảnh (standalone image paragraphs)!
 */
function isAdministrativeExamHeader(text: string): boolean {
  const clean = text.trim();
  if (!clean) return false;
  if (isExamInstructionLine(clean)) return true;
  return /^(?:SỞ\s+GD|UBND\s+|PHÒNG\s+GD|TRƯỜNG\s+THPT|TRƯỜNG\s+THCS|TRƯỜNG\s|BỘ\s+GIÁO\s+DỤC|CỘNG\s+HÒA\s+XÃ\s+HỘI|Độc\s+lập\s*[-–—]\s*Tự\s+do|NĂM\s+HỌC\s+\d{4}|ĐỀ\s+CHÍNH\s+THỨC|ĐỀ\s+KIỂM\s+TRA|ĐỀ\s+THI\b|ĐỀ\s+THAM\s+KHẢO|MÔN\s*[:.]|Môn\s+thi\s*[:.]|Thời\s+gian\s+làm\s+bài|Thời\s+gian\s*[:.]|Họ\s+và\s+tên|Họ\s+tên|Họ,\s+tên\s+thí\s+sinh|Lớp\s*[:.]\s*\d|Số\s+báo\s+danh|Mã\s+đề\s*(?:thi)?\s*[:.]|Đề\s+thi\s+gồm\s+có|Không\s+kể\s+thời\s+gian|-----\s*HẾT\s*-----|\(Đề\s+gồm|Thí\s+sinh\s+trả\s+lời\s+từ\s+câu|Mỗi\s+câu\s+hỏi\s+thí\s+sinh\s+chỉ\s+chọn|Trong\s+mỗi\s+ý\s+a\)\s*,\s*b\)\s*,\s*c\)\s*,\s*d\))/i.test(
    clean
  );
}

/**
 * Loại bỏ tiền tố "Câu X." / "X." bị dính nhầm vào dòng tiêu đề PHẦN I/II/III/IV hoặc TỰ LUẬN hoặc CÂU DẪN
 * (Do giáo viên bấm Enter từ câu trên mà chưa tắt Auto-Numbering trong Word, tạo ra "Câu 5. PHẦN III. Tự luận" hoặc "Câu 1. Thí sinh trả lời từ câu 1 đến...")
 */
function stripAccidentalQuestionPrefixFromSectionHeader(rawText: string): string {
  const clean = rawText.trim();
  if (!clean) return clean;
  const match = clean.match(
    /^(?:[*#•+\-–—\s]|\[[^\]]{1,15}\]|\([^)\d]{1,15}\))*(?:(?:Câu(?:\s+hỏi|\s+số)?|Bài(?:\s+tập)?|Question|Cau)\s*\d+|\d{1,3})\s*[.:\-–—)]+\s*(.*)$/i
  );
  if (match && match[1]) {
    const candidate = match[1].trim();
    if (
      /(?:PHẦN\s*(?:IV|III|II|I|4|3|2|1|[A-D])\b|(?:TỰ\s*LUẬN|TU\s*LUAN)\b)/i.test(candidate) ||
      isExamInstructionLine(candidate)
    ) {
      return candidate;
    }
  }
  return clean;
}

/**
 * Kiểm tra xem một dòng có phải là tiêu đề Phần Tự Luận hay không:
 * Chuẩn hóa nhận diện Tự Luận theo yêu cầu người dùng:
 * Bất kể ghi Phần III hoặc Phần IV (hoặc Phần II, Phần 2, Phần 3, Phần 4, B. Tự luận...),
 * MIỄN LÀ DÒNG CÓ CHỨA CHỮ "TỰ LUẬN" (hoặc "tu luan" không dấu) thì 100% ĐƯỢC XÁC ĐỊNH LÀ PHẦN TỰ LUẬN (PART_4)!
 * Đồng thời hỗ trợ tiêu đề thuần "PHẦN IV" / "PHẦN 4" kể cả khi không viết kèm chữ "Tự luận".
 */
export function isEssaySectionHeader(text: string): boolean {
  const clean = stripAccidentalQuestionPrefixFromSectionHeader(text);
  if (!clean) return false;

  // Loại trừ các câu hỏi cụ thể (VD: "Câu 1. Em hãy giải bài tập tự luận sau...", "Bài 1. Tự luận:")
  if (
    /^(?:[*#•+\-–—\s]|\[[^\]]{1,15}\]|\([^)\d]{1,15}\))*(?:Câu(?:\s+hỏi|\s+số)?|Bài(?:\s+tập)?|Question|Cau)\s*\d+\b/i.test(
      clean
    )
  ) {
    return false;
  }

  // Loại trừ tiêu đề hành chính đầu đề thi kiểu "Hình thức thi: Trắc nghiệm và Tự luận"
  if (
    /^(?:Hình\s+thức(?:\s+thi|\s+kiểm\s+tra)?\s*[:.]|Đề\s+(?:thi\s+)?gồm|Thời\s+gian|Hướng\s+dẫn\s+chung)/i.test(
      clean
    ) &&
    /\b(?:trắc\s*nghiệm\s*(?:và|&)\s*tự\s*luận)\b/i.test(clean)
  ) {
    return false;
  }

  // Bắt mọi biến thể chứa "TỰ LUẬN" hoặc "TU LUAN" (có hoặc không có dấu, hoa/thường):
  // Miễn là có chữ tự luận trong tiêu đề (bất kể ghi Phần III hay Phần IV)
  if (/\b(?:tự\s*luận|tu\s*luan)\b/i.test(clean)) {
    return true;
  }

  // Hoặc ghi rõ PHẦN IV / PHẦN 4 mà không phải câu hỏi
  if (
    /^(?:[*#•+\-–—\s])*(?:(?:[IVX]+|\d+|[A-D])\s*[.:\-–—)]\s*)?PHẦN\s*(?:IV|4)\b/i.test(
      clean
    )
  ) {
    return true;
  }

  return false;
}

/**
 * Nhận diện dòng TIÊU ĐỀ PHẦN dùng chung (gộp mọi biến thể đã hỗ trợ trong
 * vòng lặp phân tích + bổ sung 20/11/2026 theo chuẩn bộ cắt đề trochoi):
 * kiểu ghi KHÔNG có chữ PHẦN — "I. TRẮC NGHIỆM NHIỀU PHƯƠNG ÁN LỰA CHỌN",
 * "II. TRẮC NGHIỆM ĐÚNG SAI", "III. TRẮC NGHIỆM TRẢ LỜI NGẮN",
 * "A. TRẮC NGHIỆM..." — rất phổ biến ở đề trường, trước đây bị nhận lầm
 * thành câu hỏi hoặc bị dính vào thân câu trước.
 * Trả về PartType tương ứng, hoặc null nếu không phải tiêu đề phần.
 * ƯU TIÊN TUYỆT ĐỐI: dòng có chữ "TỰ LUẬN" -> PART_4 (qua isEssaySectionHeader).
 */
export function detectPartHeaderType(text: string): PartType | null {
  const clean = stripAccidentalQuestionPrefixFromSectionHeader(text || '');
  if (!clean) return null;
  if (isEssaySectionHeader(clean)) return 'PART_4';
  const stripped = clean.replace(/^[*#•\-–—\s]+/, '');
  if (/\b(?:tự\s*luận|tu\s*luan)\b/i.test(stripped)) return null;
  if (
    (/^(?:(?:[IVX]+|\d+)\s*[.:\-–—)]\s*)?PHẦN\s+(I|1)\b/i.test(stripped) &&
      !/PHẦN\s+(IV|III|II)/i.test(stripped)) ||
    /^(?:(?:PHẦN\s*(?:I|1)|[IVX]+|\d+|[A-D])\s*[.:\-–—)]*\s*)?(?:Câu\s+)?trắc\s+nghiệm\s+nhiều\s+phương\s+án\s+lựa\s+chọn/i.test(
      stripped
    )
  ) {
    return 'PART_1';
  }
  if (
    (/^(?:(?:[IVX]+|\d+)\s*[.:\-–—)]\s*)?PHẦN\s+(II|2)\b/i.test(stripped) &&
      !/PHẦN\s+(IV|III)/i.test(stripped)) ||
    /^(?:(?:PHẦN\s*(?:II|2)|[IVX]+|\d+|[A-D])\s*[.:\-–—)]*\s*)?(?:Câu\s+)?trắc\s+nghiệm\s+đúng\s*[\/\-–—\s]*sai/i.test(
      stripped
    )
  ) {
    return 'PART_2';
  }
  if (
    (/^(?:(?:[IVX]+|\d+)\s*[.:\-–—)]\s*)?PHẦN\s+(III|3)\b/i.test(stripped) &&
      !/PHẦN\s+(IV|III)/i.test(stripped)) ||
    /^(?:(?:PHẦN\s*(?:III|3)|[IVX]+|\d+|[A-D])\s*[.:\-–—)]*\s*)?(?:Câu\s+)?trắc\s+nghiệm\s+trả\s+lời\s+ngắn/i.test(
      stripped
    )
  ) {
    return 'PART_3';
  }
  return null;
}

/**
 * Dòng này có đủ tin cậy để làm MỐC CẮT VÙNG ĐỀ (mọi đoạn trước nó bị loại
 * khỏi vòng lặp phân tích) hay không? Với dòng có chữ PHẦN, phần chữ còn lại
 * sau "PHẦN X" phải mang tính tiêu đề (rỗng, hoặc chứa từ khoá dạng câu
 * hỏi/điểm) — tránh cắt nhầm thân câu bắt đầu bằng "Phần I..." (VD: "Phần I
 * của bài thơ gồm..."). Kiểu tiêu đề không có chữ PHẦN ("I. TRẮC NGHIỆM...")
 * thì bản thân cụm tiêu đề đã đủ đặc trưng.
 */
function isPartHeaderAnchorLine(text: string): boolean {
  const t = stripAccidentalQuestionPrefixFromSectionHeader(text || '').trim();
  if (!t || !detectPartHeaderType(t)) return false;
  const m = t
    .replace(/^[*#•\-–—\s]+/, '')
    .match(/^PHẦN\s*(?:IV|III|II|I|1|2|3|4)\b[.\:\-–—)]*\s*(.*)$/i);
  if (m) {
    const rest = (m[1] || '').trim();
    if (!rest) return true;
    // Bổ sung 05/12/2026: tiêu đề Phần I kiểu "Phần I. Nhiều lựa chọn" (đề
    // SH11-CKI) trước đây không khớp từ khoá nào nên bị loại khỏi mốc neo,
    // khiến bộ cắt vùng đề nhảy sang Phần II và nuốt mất toàn bộ Phần I.
    return /(?:trắc\s*nghiệm|đúng|sai|trả\s*lời|tự\s*luận|câu\s+hỏi|điểm|lựa\s*chọn|phương\s*án|khách\s*quan|mệnh\s*đề|đáp\s*số|điền)/i.test(
      rest
    );
  }
  return true;
}

interface ExtractedLineItem {
  label: string;
  text: string;
  fullSegment: string;
  markerStart: number;
  isStarred: boolean;
  // Nhãn trần không dấu ngoặc/chấm phía sau (vd "a Nội dung...", "A Nội dung...")
  isBareLabel?: boolean;
}

/**
 * Bóc tách tuần tự các phương án A, B, C, D trong một dòng văn bản của Phần I
 * Chống tách nhầm các từ như "Vitamin A.", "Nhóm máu B.", "Gen A." nằm bên trong nội dung đáp án
 */
function extractSequentialOptionsFromLine(
  lineText: string
): { leadingStem: string; items: ExtractedLineItem[] } {
  if (isExamInstructionLine(lineText)) {
    return { leadingStem: lineText, items: [] };
  }
  const orderedFour = findOrderedFourMarkers(lineText, ['A', 'B', 'C', 'D'], true);
  if (orderedFour) {
    const [mA, mB, mC, mD] = orderedFour;
    return {
      leadingStem: lineText.slice(0, mA.markerStart).trim(),
      items: [
        {
          label: 'A',
          text: lineText.slice(mA.contentStart, mB.markerStart).trim(),
          fullSegment: lineText.slice(mA.markerStart, mB.markerStart),
          markerStart: mA.markerStart,
          isStarred: mA.isStarred,
        },
        {
          label: 'B',
          text: lineText.slice(mB.contentStart, mC.markerStart).trim(),
          fullSegment: lineText.slice(mB.markerStart, mC.markerStart),
          markerStart: mB.markerStart,
          isStarred: mB.isStarred,
        },
        {
          label: 'C',
          text: lineText.slice(mC.contentStart, mD.markerStart).trim(),
          fullSegment: lineText.slice(mC.markerStart, mD.markerStart),
          markerStart: mC.markerStart,
          isStarred: mC.isStarred,
        },
        {
          label: 'D',
          text: lineText.slice(mD.contentStart).trim(),
          fullSegment: lineText.slice(mD.markerStart),
          markerStart: mD.markerStart,
          isStarred: mD.isStarred,
        },
      ],
    };
  }

  // Trường hợp dòng bắt đầu bằng 1 phương án A., B., C., D. (hoặc có 2 phương án trên 1 dòng chia bằng tab / khoảng trắng)
  // Marker được phép đứng ở CUỐI DÒNG với nội dung rỗng (phương án chỉ chứa
  // hình/công thức -> khi serialize qua văn bản thô chỉ còn "*C."). Bản cũ đòi
  // buộc phải có khoảng trắng + nội dung sau marker nên phương án rỗng bị rơi
  // hẳn, các phương án sau bị DỊCH LÊN và đáp án biến mất.
  const startMatch = lineText.match(/^\s*([*#]?\s*([A-D])\s*[.:)])(?:\s+|$)/);
  if (!startMatch) {
    return { leadingStem: '', items: [] };
  }

  const candidateRegex = /(?:^|\t+|\s{2,}|(?<=[.;?!])\s+)([*#]?\s*([A-D])\s*[.:)])(?:\s+|$)/g;
  const acceptedMarkers: {
    label: string;
    markerStart: number;
    contentStart: number;
    isStarred: boolean;
  }[] = [];

  let m: RegExpExecArray | null;
  while ((m = candidateRegex.exec(lineText)) !== null) {
    const fullM = m[0];
    const markerGrp = m[1];
    const lbl = m[2].toUpperCase();
    const offset = fullM.indexOf(markerGrp);
    const markerStart = m.index + (offset >= 0 ? offset : 0);
    const contentStart = m.index + fullM.length;
    const isStarred = markerGrp.startsWith('*') || markerGrp.startsWith('#');

    if (acceptedMarkers.length === 0) {
      acceptedMarkers.push({ label: lbl, markerStart, contentStart, isStarred });
    } else {
      const prevLbl = acceptedMarkers[acceptedMarkers.length - 1].label;
      // Chỉ chấp nhận tách thêm phương án trên cùng dòng nếu chữ cái tăng dần (VD: A -> B, C -> D, A -> C, B -> D)
      if (lbl.charCodeAt(0) > prevLbl.charCodeAt(0)) {
        acceptedMarkers.push({ label: lbl, markerStart, contentStart, isStarred });
      }
    }

    if (m.index === candidateRegex.lastIndex) {
      candidateRegex.lastIndex++;
    }
  }

  const items: ExtractedLineItem[] = acceptedMarkers.map((mk, idx) => {
    const nextStart =
      idx + 1 < acceptedMarkers.length ? acceptedMarkers[idx + 1].markerStart : lineText.length;
    return {
      label: mk.label,
      text: lineText.slice(mk.contentStart, nextStart).trim(),
      fullSegment: lineText.slice(mk.markerStart, nextStart),
      markerStart: mk.markerStart,
      isStarred: mk.isStarred,
    };
  });

  return {
    leadingStem: acceptedMarkers.length > 0 ? lineText.slice(0, acceptedMarkers[0].markerStart).trim() : '',
    items,
  };
}

/**
 * Bóc tách tuần tự các ý a), b), c), d) trong một dòng văn bản của Phần II (Đúng/Sai)
 * Chống tách nhầm các ký hiệu kiểu gen (aa), (bb), (ab) hoặc hình a) nằm bên trong câu
 */
function extractSequentialSubItemsFromLine(
  lineText: string,
  allowBareOrUpperLabel = false
): { leadingStem: string; items: ExtractedLineItem[] } {
  if (isExamInstructionLine(lineText)) {
    return { leadingStem: lineText, items: [] };
  }
  // Trong Phần II Đúng-Sai, ý ghi A. B. C. D. viết hoa (kể cả chung một dòng)
  // vẫn là ý a/b/c/d, không phải phương án Phần I (thầy chốt 23/12/2026).
  if (allowBareOrUpperLabel) {
    const orderedUpper = findOrderedFourMarkers(lineText, ['A', 'B', 'C', 'D'], true);
    if (orderedUpper) {
      const [mA, mB, mC, mD] = orderedUpper;
      const seg = (m: typeof mA, next?: typeof mA) => ({
        label: m.label.toLowerCase(),
        text: lineText.slice(m.contentStart, next ? next.markerStart : undefined).trim(),
        fullSegment: lineText.slice(m.markerStart, next ? next.markerStart : undefined),
        markerStart: m.markerStart,
        isStarred: m.isStarred,
      });
      return {
        leadingStem: lineText.slice(0, mA.markerStart).trim(),
        items: [seg(mA, mB), seg(mB, mC), seg(mC, mD), seg(mD)],
      };
    }
  }
  const orderedFour = findOrderedFourMarkers(lineText, ['a', 'b', 'c', 'd'], true);
  if (orderedFour) {
    const [mA, mB, mC, mD] = orderedFour;
    return {
      leadingStem: lineText.slice(0, mA.markerStart).trim(),
      items: [
        {
          label: 'a',
          text: lineText.slice(mA.contentStart, mB.markerStart).trim(),
          fullSegment: lineText.slice(mA.markerStart, mB.markerStart),
          markerStart: mA.markerStart,
          isStarred: mA.isStarred,
        },
        {
          label: 'b',
          text: lineText.slice(mB.contentStart, mC.markerStart).trim(),
          fullSegment: lineText.slice(mB.markerStart, mC.markerStart),
          markerStart: mB.markerStart,
          isStarred: mB.isStarred,
        },
        {
          label: 'c',
          text: lineText.slice(mC.contentStart, mD.markerStart).trim(),
          fullSegment: lineText.slice(mC.markerStart, mD.markerStart),
          markerStart: mC.markerStart,
          isStarred: mC.isStarred,
        },
        {
          label: 'd',
          text: lineText.slice(mD.contentStart).trim(),
          fullSegment: lineText.slice(mD.markerStart),
          markerStart: mD.markerStart,
          isStarred: mD.isStarred,
        },
      ],
    };
  }

  const startMatch = lineText.match(/^\s*([*#]?\s*([a-d])\s*[).:])\s+/);
  if (!startMatch) {
    if (allowBareOrUpperLabel) {
      // Nhãn trần không dấu ngoặc/chấm ("a Nội dung...", "A Nội dung...") hoặc
      // nhãn viết hoa có dấu ("A. Nội dung...") ở đầu dòng trong Phần II.
      // Chỉ tách một ý ở đầu dòng; vòng lặp dựng câu kiểm tra đúng thứ tự
      // a -> b -> c -> d trước khi nhận để không hút nhầm thân câu.
      const bareMatch = lineText.match(/^\s*([*#]?)\s*([a-dA-D])(?:\s*[).:])?\s+(\S[\s\S]*)$/);
      if (bareMatch) {
        const markerStart = lineText.indexOf(bareMatch[2]);
        return {
          leadingStem: '',
          items: [
            {
              label: bareMatch[2].toLowerCase(),
              text: bareMatch[3].trim(),
              fullSegment: lineText.slice(markerStart),
              markerStart,
              isStarred: bareMatch[1] === '*' || bareMatch[1] === '#',
              isBareLabel: true,
            },
          ],
        };
      }
    }
    return { leadingStem: '', items: [] };
  }

  const candidateRegex = /(?:^|\t+|\s{2,}|(?<=[.;?!])\s+)([*#]?\s*([a-d])\s*[).:])\s+/g;
  const acceptedMarkers: {
    label: string;
    markerStart: number;
    contentStart: number;
    isStarred: boolean;
  }[] = [];

  let m: RegExpExecArray | null;
  while ((m = candidateRegex.exec(lineText)) !== null) {
    const fullM = m[0];
    const markerGrp = m[1];
    const lbl = m[2].toLowerCase();
    const offset = fullM.indexOf(markerGrp);
    const markerStart = m.index + (offset >= 0 ? offset : 0);
    const contentStart = m.index + fullM.length;
    const isStarred = markerGrp.startsWith('*') || markerGrp.startsWith('#');

    if (acceptedMarkers.length === 0) {
      acceptedMarkers.push({ label: lbl, markerStart, contentStart, isStarred });
    } else {
      const prevLbl = acceptedMarkers[acceptedMarkers.length - 1].label;
      if (lbl.charCodeAt(0) > prevLbl.charCodeAt(0)) {
        acceptedMarkers.push({ label: lbl, markerStart, contentStart, isStarred });
      }
    }

    if (m.index === candidateRegex.lastIndex) {
      candidateRegex.lastIndex++;
    }
  }

  const items: ExtractedLineItem[] = acceptedMarkers.map((mk, idx) => {
    const nextStart =
      idx + 1 < acceptedMarkers.length ? acceptedMarkers[idx + 1].markerStart : lineText.length;
    return {
      label: mk.label,
      text: lineText.slice(mk.contentStart, nextStart).trim(),
      fullSegment: lineText.slice(mk.markerStart, nextStart),
      markerStart: mk.markerStart,
      isStarred: mk.isStarred,
    };
  });

  return {
    leadingStem: acceptedMarkers.length > 0 ? lineText.slice(0, acceptedMarkers[0].markerStart).trim() : '',
    items,
  };
}

/**
 * Phân bổ ảnh của các run trong MỘT đoạn văn cho từng phương án/ý theo thứ tự
 * marker: run nào nằm sau marker "A."/"B."/… (hoặc "a)"/"b)"/…) thì ảnh của
 * run thuộc về phương án/ý đó. Đây là đường duy nhất để nội dung dạng hình
 * (công thức MathType đã chuyển SVG, hình vẽ trong phương án) bám chặt vào
 * đúng phương án của nó thay vì dồn hết lên thân câu hỏi — điều kiện tiên
 * quyết để trộn phương án mà công thức không tách rời phương án.
 * Trả về map label -> ảnh và danh sách dataUrl đã phân bổ (để loại khỏi
 * ảnh cấp câu hỏi, tránh trùng lặp).
 */
function distributeRunImagesByMarker(
  runs: ParsedRun[],
  labelsInOrder: string[],
  markerPattern: RegExp
): { byLabel: Map<string, ExamImageAttachment[]>; distributedUrls: string[] } {
  const byLabel = new Map<string, ExamImageAttachment[]>();
  const distributedUrls: string[] = [];
  if (!runs || runs.length === 0 || labelsInOrder.length === 0) {
    return { byLabel, distributedUrls };
  }
  let current: string | null = null;
  let nextIdx = 0;
  for (let ri = 0; ri < runs.length; ri++) {
    const run = runs[ri];
    if (nextIdx < labelsInOrder.length) {
      const lbl = labelsInOrder[nextIdx];
      const m = run.text.match(markerPattern);
      let matched = Boolean(m && m[1] === lbl);
      if (!matched && ri + 1 < runs.length) {
        // Marker bị Word tách thành 2 run: run "D" (hoặc "*D" nếu là đáp án
        // được đánh dấu) + run ". " — dấu chấm nằm ở run kế tiếp
        const bareLetter = run.text.trim().replace(/^[*#]\s*/, '');
        if (bareLetter === lbl && /^\s*[.:)]/.test(runs[ri + 1].text)) {
          matched = true;
        }
      }
      if (matched) {
        current = lbl;
        nextIdx++;
      }
    }
    if (current && run.images && run.images.length > 0) {
      const bucket = byLabel.get(current) || [];
      bucket.push(...run.images);
      byLabel.set(current, bucket);
      for (const im of run.images) distributedUrls.push(im.dataUrl);
    }
  }
  return { byLabel, distributedUrls };
}

/**
 * Ghi lại VỊ TRÍ INLINE của từng ảnh trong một đoạn, dựa trên thứ tự run gốc:
 * với mỗi ảnh, lưu ~30 ký tự chữ ngay trước và ngay sau vị trí của ảnh trong
 * văn bản đã nối của đoạn. Các ký tự đánh dấu định dạng nội bộ (*, #) bị loại
 * khỏi neo vì chúng không tồn tại trong văn bản câu hỏi sau khi tách.
 * Ảnh không nằm trong run nào (chỉ có ở mức đoạn) thì không có neo — vị trí
 * inline của chúng không khôi phục được và sẽ xuất theo cách cũ.
 */
function computeImageAnchorsFromRuns(
  runs: ParsedRun[]
): Map<string, { before: string; after: string }> {
  const map = new Map<string, { before: string; after: string }>();
  if (!runs || runs.length === 0) return map;
  const joined = runs.map((r) => r.text).join('');
  let cursor = 0;
  for (const run of runs) {
    const runEnd = cursor + run.text.length;
    if (run.images) {
      for (const img of run.images) {
        if (!map.has(img.id)) {
          const clean = (s: string) =>
            normalizeVietnameseExamText(s).replace(/[*#]/g, '').trim();
          map.set(img.id, {
            before: clean(joined.slice(Math.max(0, runEnd - 30), runEnd)),
            after: clean(joined.slice(runEnd, runEnd + 30)),
          });
        }
      }
    }
    cursor = runEnd;
  }
  return map;
}

/**
 * Phân tích danh sách ParsedParagraph thành danh sách ExamQuestion chuẩn 3-4 phần
 * (Dùng chung cho cả bộ đọc .docx, .pdf và Trình soạn thảo văn bản Word trực tiếp)
 */
export function buildQuestionsFromParsedParagraphs(
  paragraphs: ParsedParagraph[],
  resetPerPart = true
): ExamQuestion[] {
  let currentPart: PartType = 'PART_1';
  const questions: ExamQuestion[] = [];
  let currentQuestion: ExamQuestion | null = null;
  let currentQuestionRuns: ParsedRun[] = [];
  let pendingStemParagraphs: ParsedParagraph[] = [];
  let globalIndex = 1;
  let inTrailingAnswerKeySection = false;
  let inIgnoredEssaySection = false;
  let inQuestionSolutionBlock = false;
  const trailingAnswerKeyPart1 = new Map<number, 'A' | 'B' | 'C' | 'D'>();
  const trailingAnswerKeyPart2 = new Map<number, boolean[]>();
  const trailingAnswerKeyPart3 = new Map<number, string>();
  const trailingAnswerKeyPart4 = new Map<number, string>();
  let trailingKeyCurrentPart: PartType = 'PART_1';
  let currentTrailingEssayQNum: number | null = null;
  // Ngữ liệu/đoạn dẫn đang chờ gắn vào câu hỏi theo sau (đoạn đọc hiểu, đoạn
  // văn dẫn của chùm câu...). Đoạn chờ KHÔNG bao giờ tự thành câu hỏi: gặp
  // câu hỏi thật thì nó thành phần mở đầu của thân câu đó; gặp tiêu đề phần
  // hoặc mốc HẾT thì bị bỏ. (Chuẩn bộ cắt đề trochoi, 20/11/2026.)
  let deferredContextParas: ParsedParagraph[] = [];
  // Câu được mở khi đã thấy tiêu đề PHẦN I rõ ràng: phương án ghi a) b) c) d)
  // (kể cả đánh số tự động chữ thường) trong vùng này là phương án Phần I,
  // không chuyển sang Phần II Đúng-Sai.
  const explicitPart1Questions = new WeakSet<ExamQuestion>();
  let seenExplicitPart1Header = false;

  // BẢN ĐỒ NEO VỊ TRÍ INLINE CỦA ẢNH (toàn bộ đề): imageId -> {before, after}
  // tính từ runs gốc của mọi đoạn. Dùng để gắn InlineImagePlacement vào thân
  // câu / phương án / ý con khi phân bổ ảnh, để khi xuất bản ảnh nhỏ nằm lại
  // đúng giữa câu như đề gốc thay vì bị gom xuống một dòng riêng.
  const imageAnchorMap = new Map<string, { before: string; after: string }>();
  // Cầu nối qua dataUrl: tầng trích đoạn tạo HAI object ảnh khác id cho cùng
  // một hình vật lý (một cho mức run, một cho mức đoạn) — tra theo id không
  // trúng thì tra tiếp theo dataUrl (duy nhất theo file media trong gói docx).
  const imageAnchorByDataUrl = new Map<string, { before: string; after: string }>();
  for (const p of paragraphs) {
    const m = computeImageAnchorsFromRuns(p.runs || []);
    for (const run of p.runs || []) {
      for (const im of run.images || []) {
        if (im.dataUrl && !imageAnchorByDataUrl.has(im.dataUrl)) {
          const a = m.get(im.id);
          if (a) imageAnchorByDataUrl.set(im.dataUrl, a);
        }
      }
    }
    m.forEach((v, k) => {
      if (!imageAnchorMap.has(k)) imageAnchorMap.set(k, v);
    });
  }
  const placementsFor = (
    images?: ExamImageAttachment[]
  ): InlineImagePlacement[] | undefined => {
    const out: InlineImagePlacement[] = [];
    for (const im of images || []) {
      const a =
        imageAnchorMap.get(im.id) ||
        (im.dataUrl ? imageAnchorByDataUrl.get(im.dataUrl) : undefined);
      if (a && (a.before || a.after)) {
        out.push({ imageId: im.id, before: a.before, after: a.after });
      }
    }
    return out.length > 0 ? out : undefined;
  };
  const mergeStemPlacements = (images?: ExamImageAttachment[]) => {
    if (!currentQuestion) return;
    const pls = placementsFor(images);
    if (!pls) return;
    const existing = currentQuestion.stemInlineImages || [];
    const seen = new Set(existing.map((x) => x.imageId));
    const added = pls.filter((x) => !seen.has(x.imageId));
    if (added.length > 0) {
      currentQuestion.stemInlineImages = [...existing, ...added];
    }
  };

  const parseTrailingAnswerTextLine = (lineStr: string) => {
    const cleanLine = normalizeVietnameseExamText(lineStr).trim();
    if (!cleanLine) return;

    const strippedPrefix = cleanLine.replace(/^[*#•\-–—\s]+/, '');
    if (isEssaySectionHeader(strippedPrefix)) {
      trailingKeyCurrentPart = 'PART_4';
      return;
    }
    if (
      (!/\b(?:tự\s*luận|tu\s*luan)\b/i.test(strippedPrefix) &&
        /^(?:(?:[IVX]+|\d+)\s*[.:\-–—)]\s*)?PHẦN\s+(I|1)\b/i.test(strippedPrefix) &&
        !/PHẦN\s+(IV|III|II)/i.test(strippedPrefix)) ||
      /trắc\s+nghiệm\s+nhiều\s+phương\s+án/i.test(strippedPrefix)
    ) {
      trailingKeyCurrentPart = 'PART_1';
      return;
    }
    if (
      (!/\b(?:tự\s*luận|tu\s*luan)\b/i.test(strippedPrefix) &&
        /^(?:(?:[IVX]+|\d+)\s*[.:\-–—)]\s*)?PHẦN\s+(II|2)\b/i.test(strippedPrefix) &&
        !/PHẦN\s+(IV|III)/i.test(strippedPrefix)) ||
      /trắc\s+nghiệm\s+đúng\s*[\/\-–—\s]*sai/i.test(strippedPrefix)
    ) {
      trailingKeyCurrentPart = 'PART_2';
      return;
    }
    if (
      (!/\b(?:tự\s*luận|tu\s*luan)\b/i.test(strippedPrefix) &&
        /^(?:(?:[IVX]+|\d+)\s*[.:\-–—)]\s*)?PHẦN\s+(III|3)\b/i.test(strippedPrefix)) ||
      /trắc\s+nghiệm\s+trả\s+lời\s+ngắn/i.test(strippedPrefix)
    ) {
      trailingKeyCurrentPart = 'PART_3';
      return;
    }

    // Nhận diện đáp án Đúng/Sai Phần II trong bảng đáp án cuối đề: VD "Câu 1: Đ - S - Đ - S" hoặc "Câu 1: a) Đ b) S c) Đ d) S"
    const p2ExplicitMatch = cleanLine.match(
      /(?:Câu\s*)?(\d{1,2})\s*[.:\-–—)]\s*(?:a[).:\-\s]*([ĐDSstruefalse]+)[,;\s]+b[).:\-\s]*([ĐDSstruefalse]+)[,;\s]+c[).:\-\s]*([ĐDSstruefalse]+)[,;\s]+d[).:\-\s]*([ĐDSstruefalse]+)|([ĐDS]{1})\s*[-–—,\s]\s*([ĐDS]{1})\s*[-–—,\s]\s*([ĐDS]{1})\s*[-–—,\s]\s*([ĐDS]{1})|([ĐDS]{4}))\b/i
    );
    if (p2ExplicitMatch) {
      const qNum = parseInt(p2ExplicitMatch[1], 10);
      let rawTokens: string[] = [];
      if (p2ExplicitMatch[2]) {
        rawTokens = [p2ExplicitMatch[2], p2ExplicitMatch[3], p2ExplicitMatch[4], p2ExplicitMatch[5]];
      } else if (p2ExplicitMatch[6]) {
        rawTokens = [p2ExplicitMatch[6], p2ExplicitMatch[7], p2ExplicitMatch[8], p2ExplicitMatch[9]];
      } else if (p2ExplicitMatch[10]) {
        rawTokens = p2ExplicitMatch[10].split('');
      }
      if (rawTokens.length === 4 && qNum >= 1 && qNum <= 50) {
        const boolArr = rawTokens.map((tk) => /^[ĐD]|true/i.test(tk.trim()));
        trailingAnswerKeyPart2.set(qNum, boolArr);
        return;
      }
    }

    // Nếu đang ở khu vực Phần III (Trả lời ngắn) của Bảng đáp án cuối đề
    if (trailingKeyCurrentPart === 'PART_3') {
      const p3PairRegex = /(?:Câu\s*)?(\d{1,2})\s*[.:\-–—)]\s*(-?\d+(?:[.,]\d+)?)/gi;
      let m3: RegExpExecArray | null;
      let matchedP3 = false;
      while ((m3 = p3PairRegex.exec(cleanLine)) !== null) {
        const qNum = parseInt(m3[1], 10);
        const val = m3[2].trim();
        if (qNum >= 1 && qNum <= 50 && !trailingAnswerKeyPart3.has(qNum)) {
          trailingAnswerKeyPart3.set(qNum, val);
          matchedP3 = true;
        }
      }
      if (matchedP3) return;
    }

    // Quét các cặp đáp án trắc nghiệm Phần I dạng "1.A", "1-A", "1: A", "Câu 1: A"
    const pairRegex = /(?:Câu\s*)?(\d{1,3})\s*[.:\-–—)\s]\s*([A-D])\b/gi;
    let pm: RegExpExecArray | null;
    let matchedMcq = false;
    while ((pm = pairRegex.exec(cleanLine)) !== null) {
      const qNum = parseInt(pm[1], 10);
      const ansLetter = pm[2].toUpperCase() as 'A' | 'B' | 'C' | 'D';
      if (qNum >= 1 && qNum <= 200 && !trailingAnswerKeyPart1.has(qNum)) {
        trailingAnswerKeyPart1.set(qNum, ansLetter);
        matchedMcq = true;
      }
    }

    if (!matchedMcq && !isAdministrativeExamHeader(cleanLine)) {
      const trailingEssayMatch = cleanLine.match(
        /^(?:[*#•+\-–—\s])*(?:Câu|Bài)\s*(\d{1,2})\s*(?:\([^)]{1,25}\))?\s*[.:\-–—)]\s*(.*)$/i
      );
      if (trailingEssayMatch) {
        currentTrailingEssayQNum = parseInt(trailingEssayMatch[1], 10);
        const body = trailingEssayMatch[2].trim();
        if (body) {
          const prev = trailingAnswerKeyPart4.get(currentTrailingEssayQNum) || '';
          trailingAnswerKeyPart4.set(currentTrailingEssayQNum, prev ? `${prev}\n${body}` : body);
        }
      } else if (
        currentTrailingEssayQNum !== null &&
        !/^(?:PHẦN\s+(?:I|II|III|IV|1|2|3|4)|TỰ\s+LUẬN)/i.test(cleanLine)
      ) {
        const prev = trailingAnswerKeyPart4.get(currentTrailingEssayQNum) || '';
        trailingAnswerKeyPart4.set(currentTrailingEssayQNum, prev ? `${prev}\n${cleanLine}` : cleanLine);
      }
    }
  };

  const startNewQuestionFromPara = (para: ParsedParagraph, customStemText?: string) => {
    inQuestionSolutionBlock = false;
    let stemContent = (customStemText !== undefined ? customStemText : para.fullText).trim();
    const initialImages: ExamImageAttachment[] = [...para.images];
    currentQuestionRuns = [...para.runs];

    // Bóc tách sớm nếu trong cùng đoạn mở đầu câu hỏi có dính kèm Lời giải / Hướng dẫn chấm / Đáp án
    let extractedInlineExplanation = '';
    const inlineSolMatch = stemContent.match(
      /(?:\r?\n|\s{2,}|\.\s+)(?:[*#•+\-–—\s])*(?:Lời\s*giải(?:\s*chi\s*tiết)?|Hướng\s*dẫn(?:\s*chấm|\s*giải|\s*trả\s*lời)?|Giải\s*chi\s*tiết|HDG|HDC|Thang\s*điểm|Biểu\s*điểm|Gợi\s*ý\s*đáp\s*án|Đáp\s*án\s*gợi\s*ý|Gợi\s*ý\s*trả\s*lời|Gợi\s*ý\s*làm\s*bài)\s*[:=.\-–—]\s*([\s\S]+)$/i
    );
    if (inlineSolMatch && inlineSolMatch.index !== undefined) {
      extractedInlineExplanation = inlineSolMatch[1].trim();
      stemContent = stemContent.slice(0, inlineSolMatch.index).trim();
      inQuestionSolutionBlock = true;
    }

    currentQuestion = {
      id: `q-${currentPart.toLowerCase()}-${globalIndex}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      part: currentPart,
      originalIndex: globalIndex++,
      displayIndex: 1,
      stemText: stemContent,
      hasFormula: para.hasFormula || /[√∫∑πΔαβλθ±×÷≤≥≠∈∉→∞]/.test(stemContent),
      hasImage: initialImages.length > 0,
      images: initialImages.length > 0 ? initialImages : undefined,
      stemInlineImages: placementsFor(initialImages),
      rawFormulaOmmlXml: para.rawFormulaXml,
      formulaLatex: para.formulaLatex,
      options: currentPart === 'PART_1' ? [] : undefined,
      subItems: currentPart === 'PART_2' ? [] : undefined,
      shortAnswer: currentPart === 'PART_3' ? '' : undefined,
      shortAnswerDetectedBy: currentPart === 'PART_3' ? 'NONE' : undefined,
      essayAnswer: currentPart === 'PART_4' ? extractedInlineExplanation : undefined,
      explanation: extractedInlineExplanation || undefined,
    };
    if (currentPart === 'PART_1' && seenExplicitPart1Header) {
      explicitPart1Questions.add(currentQuestion);
    }

    if (currentPart === 'PART_3') {
      const ansKeyword = stemContent.match(/(?:Đáp\s*án|Đáp\s*số|ĐS|Kết\s*quả)\s*[:=]\s*([-\d.,]+)/i);
      if (ansKeyword) {
        currentQuestion.shortAnswer = ansKeyword[1].trim();
        currentQuestion.shortAnswerDetectedBy = 'KEYWORD';
        currentQuestion.stemText = stemContent.replace(ansKeyword[0], '').trim();
      } else {
        // Chỉ nhận diện số gạch chân / tô đỏ làm đáp án nếu run đó KHÔNG phải nhãn "Câu X" ở đầu câu
        // và bản thân chuỗi được gạch chân/tô đỏ là một con số độc lập
        const nonHeaderHighlightedText = para.runs
          .filter(
            (r) =>
              (r.isUnderline || r.isRed) &&
              !/^\s*(?:[*#•+\-–—\s])*(?:Câu|Bài|Question)\b/i.test(r.text)
          )
          .map((r) => r.text)
          .join('')
          .trim();
        if (/^[*#]?\s*-?\d+(?:[.,]\d+)?\s*$/.test(nonHeaderHighlightedText)) {
          const numMatch = nonHeaderHighlightedText.match(/-?\d+(?:[.,]\d+)?/);
          if (numMatch) {
            currentQuestion.shortAnswer = numMatch[0];
            currentQuestion.shortAnswerDetectedBy = 'UNDERLINE_RED';
          }
        }
      }
    } else if (currentPart === 'PART_4') {
      const essayAnsMatch = stemContent.match(
        /(?:Đáp\s*án|Đáp\s*số|ĐS|Lời\s*giải|Hướng\s*dẫn(?:\s*chấm|\s*giải|\s*trả\s*lời)?|HDC|HDG|Gợi\s*ý(?:\s*đáp\s*án|\s*trả\s*lời|\s*làm\s*bài)?|Đáp\s*án\s*gợi\s*ý)\s*[:=]\s*([\s\S]+)$/i
      );
      if (essayAnsMatch && essayAnsMatch.index !== undefined) {
        currentQuestion.essayAnswer = essayAnsMatch[1].trim();
        currentQuestion.explanation = essayAnsMatch[1].trim();
        currentQuestion.stemText = stemContent.slice(0, essayAnsMatch.index).trim();
        inQuestionSolutionBlock = true;
      }
    }
  };

  const pushCurrentQuestion = () => {
    inQuestionSolutionBlock = false;
    if (!currentQuestion) return;

    // Chặn tuyệt đối trường hợp tiêu đề "PHẦN I/II/III/IV." bị nhận nhầm thành thân câu hỏi rỗng
    const trimmedStemCheck = (currentQuestion.stemText || '').trim();
    if (
      /^(?:[*#•+\-–—\s])*(?:(?:[IVX]+|\d+|[A-D])\s*[.:\-–—)]\s*)?(?:PHẦN\s*(?:IV|III|II|I|4|3|2|1|[A-D])|TỰ\s*LUẬN|TU\s*LUAN)\s*[.:\-–—)]*$/i.test(
        trimmedStemCheck
      )
    ) {
      const hasOpts = (currentQuestion.options || []).some((o) => (o.text || '').trim().length > 0);
      const hasSubs = (currentQuestion.subItems || []).some((s) => (s.text || '').trim().length > 0);
      if (!hasOpts && !hasSubs && !currentQuestion.hasImage) {
        currentQuestion = null;
        currentQuestionRuns = [];
        return;
      }
    }

    // Nếu câu hỏi đang ở PART_1 nhưng hoàn toàn không có phương án A,B,C,D mà lại có đủ 4 ý a), b), c), d) -> chuyển câu này sang PART_2
    if (
      currentQuestion.part === 'PART_1' &&
      !explicitPart1Questions.has(currentQuestion) &&
      (!currentQuestion.options || currentQuestion.options.length === 0)
    ) {
      const combinedCheck = [
        currentQuestion.stemText,
        ...(currentQuestion.subItems || []).map((s) => `${s.originalLabel}) ${s.text}`),
      ].join(' ');
      const hasFourUpperABCD = Boolean(
        findOrderedFourMarkers(combinedCheck, ['A', 'B', 'C', 'D'], true)
      );
      const hasFourLowerAbcd = Boolean(
        findOrderedFourMarkers(combinedCheck, ['a', 'b', 'c', 'd'], true)
      );

      if (
        !hasFourUpperABCD &&
        (hasFourLowerAbcd || (currentQuestion.subItems && currentQuestion.subItems.length >= 3))
      ) {
        currentQuestion.part = 'PART_2';
      }
    }

    if (currentQuestion.part === 'PART_1') {
      currentQuestion = enforceStrictFourOptionsPart1(currentQuestion, currentQuestionRuns);
    } else if (currentQuestion.part === 'PART_2') {
      currentQuestion = enforceStrictFourSubItemsPart2(currentQuestion, currentQuestionRuns);
    } else if (currentQuestion.part === 'PART_3') {
      if (!currentQuestion.shortAnswer?.trim()) {
        const ansKeyword = currentQuestion.stemText.match(
          /(?:Đáp\s*án|Đáp\s*số|ĐS|Kết\s*quả)\s*[:=]\s*([-\d.,]+)/i
        );
        if (ansKeyword) {
          currentQuestion.shortAnswer = ansKeyword[1].trim();
          currentQuestion.shortAnswerDetectedBy = 'KEYWORD';
          currentQuestion.stemText = currentQuestion.stemText
            .replace(ansKeyword[0], '')
            .trim();
        }
      }
    } else if (currentQuestion.part === 'PART_4') {
      const mergedEssayAns = (
        currentQuestion.essayAnswer ||
        currentQuestion.explanation ||
        ''
      ).trim();
      currentQuestion.essayAnswer = mergedEssayAns || undefined;
      if (mergedEssayAns && !currentQuestion.explanation) {
        currentQuestion.explanation = mergedEssayAns;
      }
    }
    questions.push(currentQuestion);
    currentQuestion = null;
    currentQuestionRuns = [];
  };

  // BỘ CẮT VÙNG ĐỀ (chuẩn trochoi, 20/11/2026): chỉ phân tích từ tiêu đề PHẦN
  // đầu tiên trở đi. Toàn bộ khối đoạn trước mốc đó (quốc hiệu "CỘNG HÒA XÃ
  // HỘI CHỦ NGHĨA VIỆT NAM / Độc lập – Tự do – Hạnh phúc", tên sở/trường,
  // tiêu đề đề, năm học, dòng họ tên thí sinh...) bị loại khỏi vòng lặp nên
  // KHÔNG BAO GIỜ thành câu hỏi. Không tìm thấy mốc phần tin cậy nào -> giữ
  // nguyên toàn bộ danh sách đoạn (đề tự do không có tiêu đề phần).
  let workingParagraphs = paragraphs;
  let regionCutApplied = false;
  // Chống mất nguyên một phần (05/12/2026): ghi nhớ tiêu đề PHẦN đầu tiên
  // (kể cả khi chưa đủ tin cậy làm mốc neo, vd "Phần I. Nhiều lựa chọn").
  // Nếu giữa tiêu đề đó và mốc neo đã xuất hiện câu hỏi thật thì cắt từ
  // tiêu đề sớm hơn — tuyệt đối không để bộ cắt vùng đề nuốt mất cả một
  // phần chỉ vì cách ghi tiêu đề lạ.
  const looksLikeQuestionStartPara = (txt: string): boolean => {
    const t = normalizeVietnameseExamText(txt || '').trim();
    if (!t || isExamInstructionLine(t)) return false;
    return /^(?:[*#•+\-–—\s]|\[[^\]]{1,15}\]|\([^)]{1,15}\))*(?:Câu(?:\s+hỏi|\s+số)?|Bài(?:\s+tập)?|Question|Cau)\s*\d+/i.test(
      t
    );
  };
  let firstPartHeaderIdx = -1;
  for (let i = 0; i < paragraphs.length; i++) {
    const probe = stripAccidentalQuestionPrefixFromSectionHeader(
      normalizeVietnameseExamText(paragraphs[i].fullText)
    );
    if (firstPartHeaderIdx < 0 && detectPartHeaderType(probe)) {
      firstPartHeaderIdx = i;
    }
    if (isPartHeaderAnchorLine(probe)) {
      let cutIdx = i;
      if (firstPartHeaderIdx >= 0 && firstPartHeaderIdx < i) {
        const hasQuestionBetween = paragraphs
          .slice(firstPartHeaderIdx + 1, i)
          .some((p) => looksLikeQuestionStartPara(p.fullText));
        if (hasQuestionBetween) cutIdx = firstPartHeaderIdx;
      }
      if (cutIdx > 0) {
        workingParagraphs = paragraphs.slice(cutIdx);
        regionCutApplied = true;
      }
      break;
    }
  }

  for (const para of workingParagraphs) {
    // Nếu đang ở phần Bảng đáp án / Hướng dẫn chấm cuối đề: đọc dữ liệu đáp án từ bảng (nếu có) nhưng tuyệt đối không gắn bảng vào đề thi
    if (inTrailingAnswerKeySection && para.attachedTable) {
      const rows = para.attachedTable.rows || [];
      for (let rIdx = 0; rIdx < rows.length; rIdx++) {
        const row = rows[rIdx];
        const joinedRow = row.map((c) => c.text.trim()).filter(Boolean).join(' ');
        parseTrailingAnswerTextLine(joinedRow);

        // Hỗ trợ bảng 2 dòng ngang: dòng trên là Câu 1 | Câu 2..., dòng dưới là A | B... hoặc Đáp số
        if (rIdx + 1 < rows.length && row.length >= 2 && rows[rIdx + 1].length === row.length) {
          const nextRow = rows[rIdx + 1];
          for (let cIdx = 0; cIdx < row.length; cIdx++) {
            const topCell = row[cIdx].text.trim();
            const botCell = nextRow[cIdx].text.trim();
            const qNumMatch = topCell.match(/^(?:Câu\s*)?(\d{1,3})$/i);
            if (qNumMatch && botCell) {
              parseTrailingAnswerTextLine(`Câu ${qNumMatch[1]}: ${botCell}`);
            }
          }
        }
      }
      continue;
    }

    // Nếu đoạn văn mang Bảng dữ liệu hoặc Bảng ghép đôi Cột A - Cột B thuộc câu hỏi hiện tại (và không nằm trong khối lời giải)
    if (para.attachedTable) {
      if (currentQuestion && !inQuestionSolutionBlock) {
        currentQuestion.stemTables = [...(currentQuestion.stemTables || []), para.attachedTable];
        if (para.images && para.images.length > 0) {
          currentQuestion.hasImage = true;
          currentQuestion.images = [...(currentQuestion.images || []), ...para.images];
          mergeStemPlacements(para.images);
        }
      } else if (!currentQuestion && para.images && para.images.length > 0) {
        pendingStemParagraphs.push(para);
      }
      continue;
    }

    const rawNormalizedText = normalizeVietnameseExamText(para.fullText).trim();
    const text = stripAccidentalQuestionPrefixFromSectionHeader(rawNormalizedText);
    if (!text && para.images.length === 0) continue;
    const rawJoined = normalizeVietnameseExamText(para.runs.map((r) => r.text).join(''));

    // Nhận diện mục HẾT / BẢNG ĐÁP ÁN / ĐÁP ÁN & HƯỚNG DẪN CHẤM / LỜI GIẢI CHI TIẾT ở cuối đề thi
    const isEndMarkerLine = /^(?:[-–—_*=~•\s]{2,}\s*)?HẾT(?:\s*[-–—_*=~•.!]*|\s*\(.*\))?$/i.test(text);
    const isTrailingAnswerHeading =
      /^(?:[*#•+\-–—\s])*(?:BẢNG\s+ĐÁP\s+ÁN|ĐÁP\s+ÁN(?:\s*[-–—&/]\s*|\s+VÀ\s+|\s+)(?:HƯỚNG\s+DẪN(?:\s+CHẤM|\s+GIẢI)?|THANG\s+ĐIỂM|BIỂU\s+ĐIỂM|CHI\s+TIẾT|THAM\s+KHẢO|ĐỀ\s+THI|CHÍNH\s+THỨC)|HƯỚNG\s+DẪN\s+CHẤM(?:\s*[-–—&/]\s*|\s+VÀ\s+|\s+)?(?:ĐÁP\s+ÁN|THANG\s+ĐIỂM|BIỂU\s+ĐIỂM|CHI\s+TIẾT|TỰ\s+LUẬN|TRẮC\s+NGHIỆM)?|HƯỚNG\s+DẪN\s+GIẢI(?:\s+CHI\s+TIẾT)?|LỜI\s+GIẢI\s+CHI\s+TIẾT|THANG\s+ĐIỂM\s+VÀ\s+ĐÁP\s+ÁN|BIỂU\s+ĐIỂM\s+CHẤM|ĐÁP\s+ÁN\s*[:.]?\s*$)/i.test(
        text
      );

    if (
      (regionCutApplied || questions.length >= 1 || currentQuestion) &&
      (isEndMarkerLine || isTrailingAnswerHeading)
    ) {
      pushCurrentQuestion();
      deferredContextParas = [];
      inTrailingAnswerKeySection = true;
      continue;
    }

    if (inTrailingAnswerKeySection) {
      if (!isEndMarkerLine && !isTrailingAnswerHeading) {
        parseTrailingAnswerTextLine(text);
      }
      continue;
    }

    // 1. Nhận diện linh hoạt tiêu đề chuyển PHẦN I, PHẦN II, PHẦN III, PHẦN IV (Tự luận)
    // ƯU TIÊN SỐ 1 TUYỆT ĐỐI: Bất kể ghi Phần III hay Phần IV (hoặc Phần II, Phần 2, Phần 3, Phần 4, B. Tự luận...),
    // MIỄN CÓ CHỮ "TỰ LUẬN" LÀ HỆ THỐNG XÁC ĐỊNH NGAY LÀ PHẦN TỰ LUẬN (PART_4)!
    // Gộp về một điểm duy nhất detectPartHeaderType (20/11/2026): nhận thêm kiểu
    // tiêu đề không có chữ PHẦN ("I. TRẮC NGHIỆM...", "II. TRẮC NGHIỆM ĐÚNG
    // SAI", "A. TRẮC NGHIỆM...") — trước đây các dòng đó lọt qua mọi khối nhận
    // diện, bị mở thành câu hỏi rác hoặc dính vào thân câu trước.
    const partHeaderType = detectPartHeaderType(text);
    if (partHeaderType) {
      pushCurrentQuestion();
      pendingStemParagraphs = para.images.length > 0 ? [{ ...para, fullText: '', runs: [] }] : [];
      deferredContextParas = [];
      inIgnoredEssaySection = false;
      currentPart = partHeaderType;
      seenExplicitPart1Header = partHeaderType === 'PART_1';
      continue;
    }

    if (inIgnoredEssaySection) {
      continue;
    }

    if (isAdministrativeExamHeader(text)) {
      if (para.images.length > 0) {
        if (currentQuestion && !inQuestionSolutionBlock) {
          currentQuestion.hasImage = true;
          currentQuestion.images = [...(currentQuestion.images || []), ...para.images];
          mergeStemPlacements(para.images);
        } else if (!currentQuestion) {
          pendingStemParagraphs.push({ ...para, fullText: '', runs: [] });
        }
      }
      continue;
    }

    // 2. Nhận diện bắt đầu một câu hỏi mới:
    let explicitQMatch = text.match(
      /^(?:[*#•+\-–—\s]|\[(?:NB|TH|VD|VDC|[^\]]{1,12})\]|\((?:NB|TH|VD|VDC|[^)]{1,12})\))*(?:Câu(?:\s+hỏi|\s+số)?|Bài(?:\s+tập)?|Question|Cau)\s*(\d+|[IVX]+)\s*[.:\-–—)]*\s*(?:\([^)]{1,30}\)|\[[^\]]{1,30}\])?\s*[.:\-–—)]*\s*(.*)$/i
    );
    if (explicitQMatch && isExamInstructionLine(explicitQMatch[2])) {
      explicitQMatch = null;
    }

    const currentHasCompleteOptions =
      (currentPart === 'PART_1' && (currentQuestion?.options?.length || 0) >= 4) ||
      (currentPart === 'PART_2' && (currentQuestion?.subItems?.length || 0) >= 4);

    // Hỗ trợ câu đánh số "1. ...", "2. ...", "1) ..." không có chữ "Câu" (Chỉ kích hoạt khi chưa có câu hỏi đang mở hoặc câu hỏi trước đã đủ 4 phương án)
    let numberedNoPrefixMatch =
      !explicitQMatch &&
      (!currentQuestion || currentHasCompleteOptions) &&
      !/^\s*[*#]?[A-Da-d]\s*[.:)]/.test(text)
        ? text.match(/^\s*(\d{1,3})\s*[.):]\s+([A-ZÀ-Ỹa-zà-ỹ(“"'\d].*)$/)
        : null;
    if (numberedNoPrefixMatch && isExamInstructionLine(numberedNoPrefixMatch[2])) {
      numberedNoPrefixMatch = null;
    }

    const qMatch = explicitQMatch || numberedNoPrefixMatch;

    const isAutoNumberQuestion =
      Boolean(text) &&
      para.isAutoNumbered &&
      // Ý con tự luận đánh số tự động cấp sâu (ilvl >= 1) thuộc câu cha,
      // không mở câu tự luận riêng.
      !(
        currentPart === 'PART_4' &&
        currentQuestion?.part === 'PART_4' &&
        (para.numberingLevel || 0) >= 1
      ) &&
      !/^\s*[*#]?[A-D]\s*[.:)]/i.test(text) &&
      !/^\s*[*#]?[a-d]\s*[).:]/i.test(text) &&
      !/^(?:Đáp\s*án|Đáp\s*số|ĐS|Lời\s*giải|Hướng\s*dẫn|Gợi\s*ý\s*đáp\s*án|Đáp\s*án\s*gợi\s*ý)/i.test(text) &&
      !isAdministrativeExamHeader(text) &&
      !isExamInstructionLine(text);

    if ((qMatch || isAutoNumberQuestion) && !isExamInstructionLine(text)) {
      const pendingImages = [
        ...deferredContextParas.flatMap((p) => p.images),
        ...pendingStemParagraphs.flatMap((p) => p.images),
      ];
      pushCurrentQuestion();
      pendingStemParagraphs = [];
      const baseStemContent = qMatch ? qMatch[2].trim() : text;
      // Ngữ liệu/đoạn dẫn đứng ngay trước câu hỏi (đoạn đọc hiểu của chùm câu)
      // được gắn làm phần mở đầu của thân câu này — KHÔNG thành câu hỏi riêng
      // và KHÔNG làm tăng số câu (chuẩn trochoi).
      const deferredText = deferredContextParas
        .map((p) => p.fullText.trim())
        .filter(Boolean)
        .join(' ');
      deferredContextParas = [];
      const stemContent = deferredText
        ? `${deferredText} ${baseStemContent}`.trim()
        : baseStemContent;
      const mergedParaForNewQ: ParsedParagraph =
        pendingImages.length > 0
          ? { ...para, images: [...pendingImages, ...para.images] }
          : para;
      startNewQuestionFromPara(mergedParaForNewQ, stemContent);

      // Kiểm tra xem ngay trong dòng tiêu đề câu hỏi đã dính chùm sẵn A, B, C, D hoặc a), b), c), d) chưa
      if (currentQuestion && currentPart === 'PART_1') {
        const inlineOrdered = findOrderedFourMarkers(stemContent, ['A', 'B', 'C', 'D'], true);
        if (inlineOrdered) {
          currentQuestion = enforceStrictFourOptionsPart1(currentQuestion, currentQuestionRuns);
        }
      } else if (currentQuestion && currentPart === 'PART_2') {
        const inlineSubOrdered = findOrderedFourMarkers(stemContent, ['a', 'b', 'c', 'd'], true);
        if (inlineSubOrdered) {
          currentQuestion = enforceStrictFourSubItemsPart2(currentQuestion, currentQuestionRuns);
        }
      }
      continue;
    }

    // Kiểm tra dòng Lời giải / Hướng dẫn giải / Hướng dẫn chấm / Đáp án TRƯỚC khi tách phương án để tuyệt đối không đưa lời giải vào đề thi
    // Bổ sung 05/12/2026 (thầy chốt): "Gợi ý đáp án" của câu tự luận chỉ được
    // vào đáp án/hướng dẫn chấm phía giáo viên, tuyệt đối cắt khỏi đề học sinh.
    const expMatch = text.match(
      /^(?:[*#•+\-–—\s])*(?:Lời\s*giải(?:\s*chi\s*tiết)?|Hướng\s*dẫn(?:\s*giải|\s*chấm|\s*trả\s*lời)?|Giải\s*chi\s*tiết|HDG|HDC|Đáp\s*án(?:\s*tự\s*luận|\s*chi\s*tiết|\s*đúng)?|Thang\s*điểm|Biểu\s*điểm|Gợi\s*ý\s*đáp\s*án|Đáp\s*án\s*gợi\s*ý|Gợi\s*ý\s*trả\s*lời|Gợi\s*ý\s*làm\s*bài)(?:\s*[:=.\-–—]\s*(.*))?$/i
    );
    if (expMatch && currentQuestion) {
      const expBody = (expMatch[1] || '').trim();
      if (currentQuestion.part === 'PART_3' && expBody && /^[-\d.,]+$/.test(expBody)) {
        currentQuestion.shortAnswer = expBody;
        currentQuestion.shortAnswerDetectedBy = 'KEYWORD';
      } else if (currentQuestion.part === 'PART_1' && /^[A-D]$/i.test(expBody) && currentQuestion.options) {
        const target = expBody.toUpperCase() as 'A' | 'B' | 'C' | 'D';
        // LUẬT ĐÁP ÁN (thầy chốt 20/11/2026): dòng "Đáp án: X" trong phần lời
        // giải CHỈ được áp khi trong thân câu CHƯA có phương án nào được đánh
        // dấu đúng. Nếu thân câu đã có dấu hiệu riêng mà khác với lời giải thì
        // GIỮ NGUYÊN dấu hiệu trong thân câu và ghi nhận xung đột để cảnh báo
        // giáo viên — TUYỆT ĐỐI không ghi đè đáp án đã có.
        const markedOpts = currentQuestion.options.filter((o) => o.isCorrect);
        if (markedOpts.length === 0) {
          currentQuestion.options = currentQuestion.options.map((o) => ({
            ...o,
            isCorrect: o.originalLabel === target,
            isUnderline: o.originalLabel === target,
            isRed: o.originalLabel === target,
          }));
        } else if (!markedOpts.some((o) => o.originalLabel === target)) {
          currentQuestion.answerConflictNote =
            `Phần lời giải ghi đáp án là ${target} nhưng trong thân câu phương án ` +
            `${markedOpts.map((o) => o.originalLabel).join(', ')} đang được đánh dấu đúng. ` +
            `Hệ thống giữ nguyên dấu hiệu trong thân câu; giáo viên vui lòng kiểm tra lại đáp án của câu này.`;
        }
      }
      inQuestionSolutionBlock = true;
      if (expBody) {
        currentQuestion.explanation = currentQuestion.explanation
          ? `${currentQuestion.explanation}\n${expBody}`
          : expBody;
        if (currentQuestion.part === 'PART_4') {
          currentQuestion.essayAnswer = currentQuestion.essayAnswer
            ? `${currentQuestion.essayAnswer}\n${expBody}`
            : expBody;
        }
      }
      continue;
    }

    // Nếu đang nằm trong khối Lời giải / Hướng dẫn chấm của câu hỏi hiện tại (nhiều dòng liên tiếp trước khi sang Câu mới)
    // thì tuyệt đối KHÔNG mở câu hỏi giả mới và KHÔNG cộng vào stemText của đề thi!
    if (inQuestionSolutionBlock && currentQuestion) {
      currentQuestion.explanation = currentQuestion.explanation
        ? `${currentQuestion.explanation}\n${text}`
        : text;
      if (currentQuestion.part === 'PART_4') {
        currentQuestion.essayAnswer = currentQuestion.essayAnswer
          ? `${currentQuestion.essayAnswer}\n${text}`
          : text;
      }
      if (currentQuestion.part === 'PART_1' && currentQuestion.options) {
        const chooseMatch = text.match(/(?:Chọn(?:\s+đáp\s+án)?|Đáp\s+án(?:\s+đúng)?(?:\s+là)?)\s*[:=]?\s*([A-D])\b/i);
        if (chooseMatch && !currentQuestion.options.some((o) => o.isCorrect)) {
          const target = chooseMatch[1].toUpperCase() as 'A' | 'B' | 'C' | 'D';
          currentQuestion.options = currentQuestion.options.map((o) => ({
            ...o,
            isCorrect: o.originalLabel === target,
            isUnderline: o.originalLabel === target,
            isRed: o.originalLabel === target,
          }));
        }
      }
      continue;
    }

    // XỬ LÝ ĐẶC BIỆT ĐOẠN VĂN CHỈ CHỨA HÌNH ẢNH (hoặc Hình ảnh kèm chú thích ngắn "Hình 1", "Hình bên"):
    // Nếu đang có câu hỏi hiện tại (kể cả khi câu hỏi đã đủ 4 phương án A, B, C, D nhưng ảnh đặt ở dưới 4 phương án hoặc cột bên phải),
    // gắn trực tiếp hình ảnh vào câu hỏi hiện tại chứ TUYỆT ĐỐI KHÔNG tự mở câu hỏi mới rỗng!
    const isStandaloneOrCaptionImagePara =
      para.images.length > 0 &&
      (!text ||
        /^(?:Hình|Sơ\s+đồ|Đồ\s+thị|Bảng)\s*(?:vẽ|bên|minh\s+họa|\d+[.\d]*|[a-z])?\s*[.:)]?\s*$/i.test(
          text
        ));

    if (isStandaloneOrCaptionImagePara) {
      if (currentQuestion) {
        currentQuestion.hasImage = true;
        currentQuestion.images = [...(currentQuestion.images || []), ...para.images];
        mergeStemPlacements(para.images);
        if (text && !currentHasCompleteOptions) {
          currentQuestion.stemText += (currentQuestion.stemText ? ' ' : '') + text;
        }
      } else {
        pendingStemParagraphs.push(para);
        if (pendingStemParagraphs.length > 5) {
          pendingStemParagraphs.shift();
        }
      }
      continue;
    }

    // Kiểm tra xem đoạn văn hiện tại có chứa phương án A, B, C, D hoặc ý a), b), c), d) theo đúng thứ tự không
    const optExtraction =
      currentPart === 'PART_1'
        ? extractSequentialOptionsFromLine(text)
        : { leadingStem: '', items: [] };
    const subExtraction =
      currentPart === 'PART_2' || (currentPart === 'PART_1' && optExtraction.items.length === 0)
        ? extractSequentialSubItemsFromLine(text, currentPart === 'PART_2')
        : { leadingStem: '', items: [] };

    // Nếu câu hỏi hiện tại đã đủ 4 phương án A,B,C,D (hoặc 4 ý a,b,c,d) mà gặp đoạn văn có chữ mới không phải là phương án hay lời giải:
    // KHÔNG mở câu hỏi mới ngay (sửa 20/11/2026 theo chuẩn trochoi). Đoạn văn ở
    // vị trí này rất hay là ĐOẠN DẪN/ngữ liệu của chùm câu tiếp theo hoặc thân
    // câu không nhãn của câu tiếp theo — mở câu ngay tại đây từng biến đoạn dẫn
    // thành câu hỏi rác (thân là đoạn dẫn + 4 phương án rỗng bịa thêm). Nay
    // đoạn được giữ làm NGỮ LIỆU CHỜ: câu hỏi thật theo sau (có nhãn "Câu N",
    // tự đánh số Word, hoặc dòng phương án) sẽ nhận nó làm phần mở đầu của
    // thân câu; gặp tiêu đề phần/mốc HẾT thì ngữ liệu chờ bị bỏ.
    if (
      currentQuestion &&
      currentHasCompleteOptions &&
      Boolean(text) &&
      !inQuestionSolutionBlock &&
      optExtraction.items.length === 0 &&
      subExtraction.items.length === 0 &&
      !/^(?:Đáp\s*án|Đáp\s*số|ĐS|Lời\s*giải|Hướng\s*dẫn|HDG|HDC|Giải\b|Chọn\s+[A-D]\b|Gợi\s*ý\s*đáp\s*án|Đáp\s*án\s*gợi\s*ý)/i.test(text) &&
      !isAdministrativeExamHeader(text) &&
      !isExamInstructionLine(text)
    ) {
      pushCurrentQuestion();
      deferredContextParas.push(para);
      if (deferredContextParas.length > 5) {
        deferredContextParas.shift();
      }
      continue;
    }

    // Câu trả lời ngắn KHÔNG nhãn câu và KHÔNG tự đánh số Word (thân câu chỉ là
    // đoạn văn thường): thân câu đang nằm ở ngữ liệu chờ, khi dòng "Đáp số: ..."
    // tới thì dựng câu hỏi từ ngữ liệu chờ rồi để dòng đáp số chảy tiếp xuống
    // nhánh xử lý Phần III bên dưới để nhận đáp án.
    if (
      !currentQuestion &&
      deferredContextParas.length > 0 &&
      currentPart === 'PART_3' &&
      /(?:Đáp\s*án|Đáp\s*số|ĐS|Kết\s*quả)\s*[:=]/i.test(text)
    ) {
      const deferredText = deferredContextParas
        .map((p) => p.fullText.trim())
        .filter(Boolean)
        .join(' ');
      const deferredImages = deferredContextParas.flatMap((p) => p.images);
      const firstDeferred = deferredContextParas[0];
      startNewQuestionFromPara(
        { ...firstDeferred, images: [...deferredImages, ...para.images] },
        deferredText
      );
      deferredContextParas = [];
      pendingStemParagraphs = [];
    }

    // Nếu chưa có currentQuestion (ví dụ file Word bị mất chữ "Câu 1" do macro/field)
    if (!currentQuestion) {
      if (optExtraction.items.length > 0 || subExtraction.items.length > 0) {
        const nonInstructionPending = [...deferredContextParas, ...pendingStemParagraphs].filter(
          (p) => !isAdministrativeExamHeader(p.fullText) && !isExamInstructionLine(p.fullText)
        );
        if (nonInstructionPending.length > 0) {
          const firstPending = nonInstructionPending[0];
          const combinedPendingText = nonInstructionPending
            .map((p) => p.fullText)
            .filter(Boolean)
            .join(' ');
          const combinedPendingRuns = nonInstructionPending.flatMap((p) => [
            ...p.runs,
            { text: ' ', isUnderline: false, isRed: false, isBold: false, hasFormula: false },
          ]);
          const combinedPendingImages = nonInstructionPending.flatMap((p) => p.images);
          startNewQuestionFromPara(
            {
              ...firstPending,
              fullText: combinedPendingText,
              runs: combinedPendingRuns,
              images: combinedPendingImages,
            },
            combinedPendingText
          );
          pendingStemParagraphs = [];
          deferredContextParas = [];
        } else {
          startNewQuestionFromPara(para, '');
          pendingStemParagraphs = [];
          deferredContextParas = [];
        }
      } else {
        if (!isAdministrativeExamHeader(text) && !isExamInstructionLine(text)) {
          if (deferredContextParas.length > 0) {
            // Đang có ngữ liệu chờ (đoạn dẫn/thân câu không nhãn nhiều đoạn):
            // đoạn thường tiếp theo thuộc cùng ngữ liệu đó.
            deferredContextParas.push(para);
            if (deferredContextParas.length > 5) {
              deferredContextParas.shift();
            }
          } else {
            pendingStemParagraphs.push(para);
            if (pendingStemParagraphs.length > 5) {
              pendingStemParagraphs.shift();
            }
          }
        }
        continue;
      }
    }

    if (!currentQuestion) continue;

    currentQuestionRuns.push({
      text: ' ',
      isUnderline: false,
      isRed: false,
      isBold: false,
      hasFormula: false,
    });
    currentQuestionRuns.push(...para.runs);

    // Phân bổ ảnh của đoạn văn cho từng phương án/ý theo thứ tự marker (nếu
    // đoạn này chứa phương án/ý): ảnh thuộc về phương án thì bám vào phương
    // án, không dồn lên thân câu hỏi — trừ phần ảnh đã phân bổ khỏi ảnh câu
    let paraItemImages = new Map<string, ExamImageAttachment[]>();
    let distributedParaImageUrls: string[] = [];
    if (optExtraction.items.length > 0) {
      const dist = distributeRunImagesByMarker(
        para.runs,
        optExtraction.items.map((i) => i.label),
        /^\s*[*#]?\s*([A-D])\s*[.:)]/
      );
      paraItemImages = dist.byLabel;
      distributedParaImageUrls = dist.distributedUrls;
    } else if (subExtraction.items.length > 0) {
      const dist = distributeRunImagesByMarker(
        para.runs,
        subExtraction.items.map((i) => i.label),
        /^\s*[*#]?\s*([a-d])\s*[).:]/
      );
      paraItemImages = dist.byLabel;
      distributedParaImageUrls = dist.distributedUrls;
    }

    if (para.images.length > 0) {
      let keptParaImages = para.images;
      if (distributedParaImageUrls.length > 0) {
        const remainingDistributed = [...distributedParaImageUrls];
        keptParaImages = para.images.filter((im) => {
          const ix = remainingDistributed.indexOf(im.dataUrl);
          if (ix >= 0) {
            remainingDistributed.splice(ix, 1);
            return false;
          }
          return true;
        });
      }
      if (keptParaImages.length > 0) {
        currentQuestion.hasImage = true;
        currentQuestion.images = [...(currentQuestion.images || []), ...keptParaImages];
        mergeStemPlacements(keptParaImages);
      }
    }

    if (!text) continue;

    // 3. Xử lý nội dung bên trong câu hỏi tùy theo từng Phần
    if (currentQuestion.part === 'PART_1') {
      if (optExtraction.items.length > 0) {
        if (optExtraction.leadingStem) {
          currentQuestion.stemText +=
            (currentQuestion.stemText ? ' ' : '') + optExtraction.leadingStem;
        }
        for (const item of optExtraction.items) {
          const label = item.label as 'A' | 'B' | 'C' | 'D';
          const hl = checkRangeHighlight(
            para.runs,
            rawJoined,
            item.text,
            item.markerStart,
            item.fullSegment
          );
          const isCorrect = item.isStarred || hl.isUnderline || hl.isRed;

          currentQuestion.options = currentQuestion.options || [];
          currentQuestion.options.push({
            id: `${currentQuestion.id}-opt-${label}-${currentQuestion.options.length}`,
            originalLabel: label,
            currentLabel: label,
            text: item.text,
            images: paraItemImages.get(label),
            inlineImages: placementsFor(paraItemImages.get(label)),
            isUnderline: hl.isUnderline || item.isStarred,
            isRed: hl.isRed || item.isStarred,
            isCorrect,
          });
        }
      } else if (
        subExtraction.items.length > 0 &&
        explicitPart1Questions.has(currentQuestion)
      ) {
        // Đã có tiêu đề PHẦN I rõ ràng mà phương án ghi a) b) c) d) (kể cả
        // đánh số tự động chữ thường): vẫn là phương án A/B/C/D của Phần I.
        if (subExtraction.leadingStem) {
          currentQuestion.stemText +=
            (currentQuestion.stemText ? ' ' : '') + subExtraction.leadingStem;
        }
        for (const item of subExtraction.items) {
          const label = item.label.toUpperCase() as 'A' | 'B' | 'C' | 'D';
          const hl = checkRangeHighlight(
            para.runs,
            rawJoined,
            item.text,
            item.markerStart,
            item.fullSegment
          );
          const isCorrect = item.isStarred || hl.isUnderline || hl.isRed;
          currentQuestion.options = currentQuestion.options || [];
          currentQuestion.options.push({
            id: `${currentQuestion.id}-opt-${label}-${currentQuestion.options.length}`,
            originalLabel: label,
            currentLabel: label,
            text: item.text,
            images: paraItemImages.get(item.label),
            inlineImages: placementsFor(paraItemImages.get(item.label)),
            isUnderline: hl.isUnderline || item.isStarred,
            isRed: hl.isRed || item.isStarred,
            isCorrect,
          });
        }
      } else if (subExtraction.items.length > 0 && (!currentQuestion.options || currentQuestion.options.length === 0)) {
        // Câu hỏi Đúng/Sai (a, b, c, d) nhưng trong đề không có dòng tiêu đề "PHẦN II"
        currentQuestion.part = 'PART_2';
        currentQuestion.options = undefined;
        currentQuestion.subItems = [];
        if (subExtraction.leadingStem) {
          currentQuestion.stemText +=
            (currentQuestion.stemText ? ' ' : '') + subExtraction.leadingStem;
        }
        for (const item of subExtraction.items) {
          const label = item.label as 'a' | 'b' | 'c' | 'd';
          const hl = checkRangeHighlight(
            para.runs,
            rawJoined,
            item.text,
            item.markerStart,
            item.fullSegment
          );
          const isTrue = item.isStarred || hl.isUnderline || hl.isRed;
          currentQuestion.subItems.push({
            id: `${currentQuestion.id}-sub-${label}-${currentQuestion.subItems.length}`,
            originalLabel: label,
            currentLabel: label,
            text: item.text,
            images: paraItemImages.get(label),
            inlineImages: placementsFor(paraItemImages.get(label)),
            isUnderline: hl.isUnderline || item.isStarred,
            isRed: hl.isRed || item.isStarred,
            isTrue,
            isTrueExplicit: isTrue,
          });
        }
      } else {
        currentQuestion.stemText += (currentQuestion.stemText ? ' ' : '') + text;
      }
    } else if (currentQuestion.part === 'PART_2') {
      const p2Extraction = extractSequentialSubItemsFromLine(text, true);
      // Nhãn trần ("a Nội dung...") chỉ nhận khi đúng ý kế tiếp theo thứ tự
      // a -> b -> c -> d; sai thứ tự thì giữ nguyên là thân câu.
      const bareOutOfOrder =
        p2Extraction.items.length === 1 &&
        p2Extraction.items[0].isBareLabel &&
        'abcd'.indexOf(p2Extraction.items[0].label) !== (currentQuestion.subItems?.length || 0);
      if (p2Extraction.items.length > 0 && !bareOutOfOrder) {
        if (p2Extraction.leadingStem) {
          currentQuestion.stemText +=
            (currentQuestion.stemText ? ' ' : '') + p2Extraction.leadingStem;
        }
        for (const item of p2Extraction.items) {
          const label = item.label as 'a' | 'b' | 'c' | 'd';
          const hl = checkRangeHighlight(
            para.runs,
            rawJoined,
            item.text,
            item.markerStart,
            item.fullSegment
          );
          const isTrue = item.isStarred || hl.isUnderline || hl.isRed;

          currentQuestion.subItems = currentQuestion.subItems || [];
          currentQuestion.subItems.push({
            id: `${currentQuestion.id}-sub-${label}-${currentQuestion.subItems.length}`,
            originalLabel: label,
            currentLabel: label,
            text: item.text,
            images: paraItemImages.get(label),
            inlineImages: placementsFor(paraItemImages.get(label)),
            isUnderline: hl.isUnderline || item.isStarred,
            isRed: hl.isRed || item.isStarred,
            isTrue,
            isTrueExplicit: isTrue,
          });
        }
      } else {
        currentQuestion.stemText += (currentQuestion.stemText ? ' ' : '') + text;
      }
    } else if (currentQuestion.part === 'PART_3') {
      const ansKeyword = text.match(/(?:Đáp\s*án|Đáp\s*số|ĐS|Kết\s*quả)\s*[:=]\s*([-\d.,]+)/i);
      if (ansKeyword) {
        currentQuestion.shortAnswer = ansKeyword[1].trim();
        currentQuestion.shortAnswerDetectedBy = 'KEYWORD';
      } else if (/^[*#]?\s*-?\d+(?:[.,]\d+)?\s*$/.test(text) && !currentQuestion.shortAnswer) {
        const numMatch = text.match(/-?\d+(?:[.,]\d+)?/);
        if (numMatch) {
          currentQuestion.shortAnswer = numMatch[0];
          currentQuestion.shortAnswerDetectedBy = 'UNDERLINE_RED';
        }
      } else if ((para.hasUnderline || para.hasRed) && !currentQuestion.shortAnswer) {
        const highlightedOnly = para.runs
          .filter((r) => r.isUnderline || r.isRed)
          .map((r) => r.text)
          .join('')
          .trim();
        if (/^[*#]?\s*-?\d+(?:[.,]\d+)?\s*$/.test(highlightedOnly)) {
          const numMatch = highlightedOnly.match(/-?\d+(?:[.,]\d+)?/);
          if (numMatch) {
            currentQuestion.shortAnswer = numMatch[0];
            currentQuestion.shortAnswerDetectedBy = 'UNDERLINE_RED';
          }
        } else {
          currentQuestion.stemText += (currentQuestion.stemText ? ' ' : '') + text;
        }
      } else {
        currentQuestion.stemText += (currentQuestion.stemText ? ' ' : '') + text;
      }
    } else if (currentQuestion.part === 'PART_4') {
      const essayAnsLine = text.match(
        /^(?:[*#•+\-–—\s])*(?:Đáp\s*án|Đáp\s*số|ĐS|Kết\s*quả|Lời\s*giải|Hướng\s*dẫn(?:\s*chấm|\s*giải|\s*trả\s*lời)?|HDC|HDG|Giải|Thang\s*điểm|Biểu\s*điểm|Gợi\s*ý(?:\s*đáp\s*án|\s*trả\s*lời|\s*làm\s*bài)?|Đáp\s*án\s*gợi\s*ý)(?:\s*[:=.\-–—]\s*(.*))?$/i
      );
      if (essayAnsLine) {
        inQuestionSolutionBlock = true;
        const ansBody = (essayAnsLine[1] || '').trim();
        if (ansBody) {
          currentQuestion.essayAnswer = currentQuestion.essayAnswer
            ? `${currentQuestion.essayAnswer}\n${ansBody}`.trim()
            : ansBody;
          currentQuestion.explanation = currentQuestion.essayAnswer;
        }
      } else if (inQuestionSolutionBlock || (currentQuestion.essayAnswer !== undefined && currentQuestion.essayAnswer.length > 0)) {
        inQuestionSolutionBlock = true;
        currentQuestion.essayAnswer = currentQuestion.essayAnswer
          ? `${currentQuestion.essayAnswer}\n${text}`
          : text;
        currentQuestion.explanation = currentQuestion.essayAnswer;
      } else {
        currentQuestion.stemText += (currentQuestion.stemText ? '\n' : '') + text;
      }
    }
  }

  pushCurrentQuestion();

  // Nếu tệp có BẢNG ĐÁP ÁN ở cuối đề (1.A 2.B 3.C...), áp dụng đáp án chuẩn của giáo viên cho các câu Phần I
  // LUẬT ĐÁP ÁN (thầy chốt 20/11/2026): bảng đáp án cuối đề CHỈ lấp chỗ trống
  // (câu chưa có bất kỳ dấu hiệu đáp án nào). Nếu thân câu đã có dấu hiệu riêng
  // mà KHÁC với bảng đáp án thì GIỮ NGUYÊN dấu hiệu trong thân câu và ghi nhận
  // xung đột để cảnh báo — không bao giờ ghi đè.
  if (trailingAnswerKeyPart1.size > 0) {
    let p1Idx = 0;
    for (const q of questions) {
      if (q.part === 'PART_1' && q.options && q.options.length === 4) {
        p1Idx++;
        const mappedAns = trailingAnswerKeyPart1.get(p1Idx) || trailingAnswerKeyPart1.get(q.originalIndex);
        if (!mappedAns) continue;
        const markedLabels = q.options.filter((o) => o.isCorrect).map((o) => o.originalLabel);
        if (markedLabels.length === 0) {
          q.options = q.options.map((o) => ({
            ...o,
            isCorrect: o.originalLabel === mappedAns,
            isUnderline: o.originalLabel === mappedAns,
            isRed: o.originalLabel === mappedAns,
          }));
        } else if (!markedLabels.includes(mappedAns)) {
          q.answerConflictNote =
            `Bảng đáp án cuối đề ghi đáp án là ${mappedAns} nhưng trong thân câu phương án ` +
            `${markedLabels.join(', ')} đang được đánh dấu đúng. Hệ thống giữ nguyên dấu hiệu ` +
            `trong thân câu; giáo viên vui lòng kiểm tra lại đáp án của câu này.`;
        }
      }
    }
  }

  // Nếu tệp có BẢNG ĐÁP ÁN PHẦN II (Đúng/Sai) ở cuối đề, áp dụng đáp án chuẩn của giáo viên cho các câu Phần II
  // LUẬT ĐÁP ÁN: chỉ áp khi câu CHƯA có ý nào mang dấu hiệu tường minh trong
  // thân câu. Đã có dấu hiệu mà bảng đáp án nói khác -> giữ nguyên thân câu +
  // ghi nhận xung đột để cảnh báo (trước đây khối này GHI ĐÈ vô điều kiện).
  if (trailingAnswerKeyPart2.size > 0) {
    let p2Idx = 0;
    for (const q of questions) {
      if (q.part === 'PART_2' && q.subItems && q.subItems.length === 4) {
        p2Idx++;
        const mappedBools = trailingAnswerKeyPart2.get(p2Idx) || trailingAnswerKeyPart2.get(q.originalIndex);
        if (mappedBools && mappedBools.length === 4) {
          const hasInlineSignal = q.subItems.some(
            (s) => s.isTrue || s.isUnderline || s.isRed || s.isTrueExplicit
          );
          if (!hasInlineSignal) {
            q.subItems = q.subItems.map((s, idx) => ({
              ...s,
              isTrue: mappedBools[idx],
              isUnderline: mappedBools[idx],
              isRed: mappedBools[idx],
              isTrueExplicit: true,
            }));
          } else {
            const differs = q.subItems.some((s, idx) => Boolean(s.isTrue) !== Boolean(mappedBools[idx]));
            if (differs) {
              q.answerConflictNote =
                `Bảng đáp án cuối đề ghi thứ tự Đúng/Sai khác với dấu hiệu Đúng/Sai đã đánh dấu ` +
                `trong thân câu. Hệ thống giữ nguyên dấu hiệu trong thân câu; giáo viên vui lòng ` +
                `kiểm tra lại đáp án của câu này.`;
            }
          }
        }
      }
    }
  }

  // Nếu tệp có BẢNG ĐÁP ÁN PHẦN III (Trả lời ngắn) ở cuối đề, áp dụng đáp số chuẩn của giáo viên cho các câu Phần III
  // LUẬT ĐÁP ÁN: chỉ lấp khi đáp số trong thân câu đang trống; đã có đáp số mà
  // bảng cuối đề ghi khác -> giữ nguyên + ghi nhận xung đột để cảnh báo.
  if (trailingAnswerKeyPart3.size > 0) {
    let p3Idx = 0;
    for (const q of questions) {
      if (q.part === 'PART_3') {
        p3Idx++;
        const mappedShortAns = trailingAnswerKeyPart3.get(p3Idx) || trailingAnswerKeyPart3.get(q.originalIndex);
        if (mappedShortAns) {
          if (!q.shortAnswer?.trim()) {
            q.shortAnswer = mappedShortAns.trim();
            q.shortAnswerDetectedBy = 'KEYWORD';
          } else if (q.shortAnswer.trim() !== mappedShortAns.trim()) {
            q.answerConflictNote =
              `Bảng đáp án cuối đề ghi đáp số là "${mappedShortAns.trim()}" nhưng trong thân câu ` +
              `đáp số đang là "${q.shortAnswer.trim()}". Hệ thống giữ nguyên đáp số trong thân câu; ` +
              `giáo viên vui lòng kiểm tra lại đáp án của câu này.`;
          }
        }
      }
    }
  }

  // Nếu tệp có HƯỚNG DẪN CHẤM TỰ LUẬN ở cuối đề, tự động gán vào essayAnswer của các câu Phần IV (chỉ dùng cho Bảng đáp án chung)
  if (trailingAnswerKeyPart4.size > 0) {
    let p4Idx = 0;
    for (const q of questions) {
      if (q.part === 'PART_4') {
        p4Idx++;
        const mappedEssayAns = trailingAnswerKeyPart4.get(p4Idx);
        if (mappedEssayAns && !q.essayAnswer?.trim()) {
          q.essayAnswer = mappedEssayAns.trim();
          q.explanation = mappedEssayAns.trim();
        }
      }
    }
  }

  // Cơ chế dự phòng cuối cùng (Zero-Failure Fallback):
  // Nếu tệp Word có nội dung đoạn văn nhưng hoàn toàn không theo chuẩn Câu 1 / A. B. C. D. thông thường,
  // tự động gom các đoạn văn có nội dung thành câu hỏi để giáo viên vẫn xem và chỉnh sửa được trên giao diện!
  if (questions.length === 0 && workingParagraphs.length > 0) {
    const meaningfulParas = workingParagraphs.filter(
      (p) =>
        (p.fullText.trim().length > 2 || p.images.length > 0) &&
        !isAdministrativeExamHeader(p.fullText)
    );
    if (meaningfulParas.length > 0) {
      let idx = 1;
      for (let i = 0; i < meaningfulParas.length; i++) {
        const p = meaningfulParas[i];
        const fallbackQ: ExamQuestion = {
          id: `q-fallback-${idx}-${Date.now()}`,
          part: 'PART_1',
          originalIndex: idx,
          displayIndex: idx,
          stemText: p.fullText.trim() || `Câu hỏi hình ảnh ${idx}`,
          hasFormula: p.hasFormula,
          hasImage: p.images.length > 0,
          images: p.images.length > 0 ? p.images : undefined,
          options: [],
        };
        questions.push(enforceStrictFourOptionsPart1(fallbackQ, p.runs));
        idx++;
      }
    }
  }

  const cleanedQuestions = questions
    .filter((q) => {
      const cleanStem = (q.stemText || '').trim();
      if (!cleanStem) {
        return (q.images && q.images.length > 0) || (q.options && q.options.length > 0);
      }
      return !isExamInstructionLine(cleanStem);
    })
    .map((q) => {
      const stripped = stripLeadingExamInstructionFromStem(q.stemText || '');
      if (stripped !== q.stemText) {
        return { ...q, stemText: stripped };
      }
      return q;
    });

  return recalculateQuestionNumbering(cleanedQuestions, resetPerPart);
}

/**
 * Phân tích văn bản thô (từ khung Soạn thảo trực tiếp như Word hoặc dán từ Clipboard)
 * Tự động tách câu hỏi dính chùm và ép chuẩn 4 đáp án cho Phần I & Phần II
 */
/**
 * Ký hiệu giữ chỗ cho phương án/ý mà nội dung CHỈ nằm ở ảnh đính kèm
 * (công thức MathType dạng hình, đồ thị làm phương án...). Khi serialize đề
 * sang văn bản thô (khung Trang Word A4), phương án như vậy không có chữ để
 * ghi — nếu ghi rỗng thì dòng marker bị các bộ tách câu đánh rơi (và đáp án
 * biến mất). Ký hiệu này giữ cho dòng tồn tại đúng vị trí; sau khi tách câu
 * nó được gỡ về rỗng trung thực, ảnh thật do khâu merge ghép lại.
 */
export const MEDIA_ONLY_OPTION_PLACEHOLDER = '⟦HÌNH⟧';

export function parseRawTextToExamQuestions(
  rawText: string,
  resetPerPart = true
): ExamQuestion[] {
  const normalizedRaw = normalizeVietnameseExamText(rawText);
  const lines = normalizedRaw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const rawParas: ParsedParagraph[] = [];
  for (const line of lines) {
    const p: ParsedParagraph = {
      fullText: line,
      runs: [
        {
          text: line,
          isUnderline: false,
          isRed: false,
          isBold: false,
          hasFormula: /[√∫∑πΔαβλθ±×÷≤≥≠∈∉→∞]/.test(line),
        },
      ],
      hasUnderline: false,
      hasRed: false,
      hasFormula: /[√∫∑πΔαβλθ±×÷≤≥≠∈∉→∞]/.test(line),
      isAutoNumbered: false,
      images: [],
    };
    rawParas.push(...splitClumpedParagraphIntoLogicalParagraphs(p));
  }

  const built = buildQuestionsFromParsedParagraphs(rawParas, resetPerPart);
  // Gỡ ký hiệu giữ chỗ ⟦HÌNH⟧ về nội dung chữ rỗng trung thực (nội dung thật
  // nằm ở ảnh đính kèm; khâu merge của App sẽ ghép ảnh lại từ bản đồ họa).
  return built.map((q) => ({
    ...q,
    options: q.options?.map((o) =>
      o.text.trim() === MEDIA_ONLY_OPTION_PLACEHOLDER ? { ...o, text: '' } : o
    ),
    subItems: q.subItems?.map((s) =>
      s.text.trim() === MEDIA_ONLY_OPTION_PLACEHOLDER ? { ...s, text: '' } : s
    ),
  }));
}

/**
 * Phân tích dữ liệu HTML khi giáo viên Copy & Paste trực tiếp từ Microsoft Word vào trình duyệt (hoặc từ Mammoth HTML):
 * - Nhận diện chính xác cả thẻ <u>, <ins>, style="text-decoration: underline", "text-underline: single"
 * - Nhận diện chính xác cả màu chữ đỏ (color: red, #ff0000, rgb(255,0,0)...)
 * - Bắt trọn các trường hợp chỉ gạch chân chữ cái <u>a</u>), hoặc <u>a)</u>, hoặc <u>a) </u> ở Phần II và Phần I
 * - Bóc tách đầy đủ các thẻ <img src="data:image/..."> nhúng trong HTML
 */
export function parseClipboardHtmlToExamQuestions(
  htmlString: string,
  fallbackPlainText: string,
  resetPerPart = true
): ExamQuestion[] {
  if (!htmlString || !htmlString.trim()) {
    return parseRawTextToExamQuestions(fallbackPlainText, resetPerPart);
  }

  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(htmlString, 'text/html');
    const rawParas: ParsedParagraph[] = [];

    const isElementUnderlined = (el: Element | null): boolean => {
      let curr: Element | null = el;
      while (curr && curr.tagName !== 'BODY' && curr.tagName !== 'HTML') {
        const tag = curr.tagName.toUpperCase();
        if (tag === 'U' || tag === 'INS') return true;
        const styleAttr = (curr.getAttribute('style') || '').toLowerCase();
        if (
          /text-decoration(?:-line)?\s*:\s*[^;]*underline/.test(styleAttr) ||
          /text-underline\s*:\s*(?!none)[a-z]+/.test(styleAttr)
        ) {
          return true;
        }
        curr = curr.parentElement;
      }
      return false;
    };

    const isElementRed = (el: Element | null): boolean => {
      let curr: Element | null = el;
      while (curr && curr.tagName !== 'BODY' && curr.tagName !== 'HTML') {
        const colorAttr = (curr.getAttribute('color') || '').replace('#', '').toUpperCase().trim();
        if (colorAttr && (RED_COLOR_HEXES.has(colorAttr) || colorAttr === 'RED')) {
          return true;
        }
        const styleAttr = (curr.getAttribute('style') || '').toLowerCase();
        const colorMatch = styleAttr.match(/(?:^|;|\s)color\s*:\s*([^;]+)/);
        if (colorMatch) {
          const val = colorMatch[1].trim();
          if (
            val === 'red' ||
            val === 'crimson' ||
            val === 'darkred' ||
            val === 'firebrick' ||
            /^#(?:ff0000|f00|c00000|e00000|d00000|dc2626|ef4444|b91c1c)/i.test(val) ||
            /^rgb\(\s*(?:1[89]\d|2[0-5]\d)\s*,\s*(?:[0-5]?\d)\s*,\s*(?:[0-5]?\d)\s*\)/i.test(val)
          ) {
            return true;
          }
        }
        curr = curr.parentElement;
      }
      return false;
    };

    const blockNodes = doc.body.querySelectorAll('p, li, div, tr, h1, h2, h3, h4');
    const containers = blockNodes.length > 0 ? Array.from(blockNodes) : [doc.body];
    let imgCounter = 1;

    for (const block of containers) {
      if (
        (block.tagName === 'DIV' || block.tagName === 'TR') &&
        block.querySelector('p, li')
      ) {
        continue;
      }

      const runs: ParsedRun[] = [];
      const blockImages: ExamImageAttachment[] = [];

      const imgElements = block.querySelectorAll('img');
      for (let i = 0; i < imgElements.length; i++) {
        const imgEl = imgElements[i];
        const src = (imgEl.getAttribute('src') || '').trim();
        if (src && (src.startsWith('data:image/') || src.startsWith('blob:') || src.startsWith('http'))) {
          const wAttr = parseInt(imgEl.getAttribute('width') || '0', 10);
          const hAttr = parseInt(imgEl.getAttribute('height') || '0', 10);
          const widthTwips = wAttr > 20 ? Math.min(4800, wAttr * 15) : 2600;
          const heightTwips = hAttr > 20 ? Math.min(3600, hAttr * 15) : 1700;
          blockImages.push({
            id: `img-html-${imgCounter}-${Date.now()}`,
            fileName: `clipboard_image_${imgCounter}.png`,
            dataUrl: src,
            widthTwips,
            heightTwips,
            aspectRatio: Number((widthTwips / Math.max(1, heightTwips)).toFixed(4)),
            dpi: 300,
          });
          imgCounter++;
        }
      }

      const walkTextNodes = (node: Node) => {
        if (node.nodeType === Node.TEXT_NODE) {
          const txt = normalizeVietnameseExamText(node.textContent || '');
          if (txt) {
            const parentEl = node.parentElement;
            let vertAlign: 'subscript' | 'superscript' | undefined;
            let currTag: Element | null = parentEl;
            while (currTag && currTag.tagName !== 'BODY') {
              const tName = currTag.tagName.toUpperCase();
              if (tName === 'SUB') {
                vertAlign = 'subscript';
                break;
              }
              if (tName === 'SUP') {
                vertAlign = 'superscript';
                break;
              }
              currTag = currTag.parentElement;
            }
            const formattedTxt =
              vertAlign === 'subscript' && txt.trim()
                ? `_{${txt.trim()}}`
                : vertAlign === 'superscript' && txt.trim()
                ? `^{${txt.trim()}}`
                : txt;
            runs.push({
              text: formattedTxt,
              isUnderline: isElementUnderlined(parentEl),
              isRed: isElementRed(parentEl),
              isBold: false,
              vertAlign,
              hasFormula: Boolean(vertAlign) || /[√∫∑πΔαβλθ±×÷≤≥≠∈∉→⇌∞]/.test(txt),
            });
          }
        } else if (node.nodeType === Node.ELEMENT_NODE) {
          const el = node as Element;
          if (el.tagName === 'BR') {
            runs.push({
              text: '\n',
              isUnderline: false,
              isRed: false,
              isBold: false,
              hasFormula: false,
            });
          } else {
            for (let i = 0; i < el.childNodes.length; i++) {
              walkTextNodes(el.childNodes[i]);
            }
          }
        }
      };

      walkTextNodes(block);
      const markedRuns = injectFormattingMarkersIntoRuns(runs);
      const fullText = normalizeVietnameseExamText(markedRuns.map((r) => r.text).join('')).trim();
      if (!fullText && blockImages.length === 0) continue;

      const p: ParsedParagraph = {
        fullText,
        runs: markedRuns,
        hasUnderline: markedRuns.some((r) => r.isUnderline && r.text.trim().length > 0),
        hasRed: markedRuns.some((r) => r.isRed && r.text.trim().length > 0),
        hasFormula: markedRuns.some((r) => r.hasFormula),
        isAutoNumbered: block.tagName === 'LI',
        images: blockImages,
      };
      rawParas.push(...splitClumpedParagraphIntoLogicalParagraphs(p));
    }

    if (rawParas.length > 0) {
      return buildQuestionsFromParsedParagraphs(mergeStandaloneTableHeadersAndOptions(rawParas), resetPerPart);
    }
  } catch {
    // Fallback sang plain text nếu HTML không hợp lệ
  }

  return parseRawTextToExamQuestions(fallbackPlainText, resetPerPart);
}

export function serializeQuestionsToWordRawText(questions: ExamQuestion[]): string {
  const p1 = questions.filter((q) => q.part === 'PART_1');
  const p2 = questions.filter((q) => q.part === 'PART_2');
  const p3 = questions.filter((q) => q.part === 'PART_3');
  const p4 = questions.filter((q) => q.part === 'PART_4');

  const sections: string[] = [];

  if (p1.length > 0) {
    sections.push('PHẦN I. Câu trắc nghiệm nhiều phương án lựa chọn.');
    for (const q of p1) {
      const optsLine = (q.options || [])
        .map((o) => {
          const txt =
            (o.text || '').trim() ||
            (o.images && o.images.length > 0 ? MEDIA_ONLY_OPTION_PLACEHOLDER : '');
          return `${o.isCorrect ? '*' : ''}${o.currentLabel}. ${txt}`;
        })
        .join('\n');
      sections.push(`Câu ${q.displayIndex}. ${q.stemText}\n${optsLine}`);
    }
  }

  if (p2.length > 0) {
    sections.push('\nPHẦN II. Câu trắc nghiệm đúng sai.');
    for (const q of p2) {
      const subsLine = (q.subItems || [])
        .map((s) => {
          const txt =
            (s.text || '').trim() ||
            (s.images && s.images.length > 0 ? MEDIA_ONLY_OPTION_PLACEHOLDER : '');
          return `${s.isTrue ? '*' : ''}${s.currentLabel}) ${txt} (${s.isTrue ? 'Đ' : 'S'})`;
        })
        .join('\n');
      sections.push(`Câu ${q.displayIndex}. ${q.stemText}\n${subsLine}`);
    }
  }

  if (p3.length > 0) {
    sections.push('\nPHẦN III. Câu trắc nghiệm trả lời ngắn.');
    for (const q of p3) {
      sections.push(
        `Câu ${q.displayIndex}. ${q.stemText}\nĐáp án: ${q.shortAnswer || ''}`
      );
    }
  }

  if (p4.length > 0) {
    const essayRoman =
      p3.length === 0 && p2.length === 0
        ? 'PHẦN II'
        : p3.length === 0
        ? 'PHẦN III'
        : 'PHẦN IV';
    sections.push(`\n${essayRoman}. Tự luận.`);
    for (const q of p4) {
      const ansText = (q.essayAnswer || q.explanation || '').trim();
      sections.push(
        ansText
          ? `Câu ${q.displayIndex}. ${q.stemText}\nĐáp án: ${ansText}`
          : `Câu ${q.displayIndex}. ${q.stemText}`
      );
    }
  }

  return sections.join('\n\n');
}

/**
 * Ghép lại tài sản đồ họa (ảnh/bảng/công thức) từ danh sách câu hỏi HIỆN CÓ
 * (bản đồ họa đầy đủ) vào danh sách câu hỏi vừa tách lại từ VĂN BẢN THÔ
 * (khung Trang Word A4). Văn bản thô không mang theo ảnh nên nếu chỉ ghép ở
 * cấp thân câu như trước đây, MỌI ảnh của phương án Phần I và ý con Phần II
 * đều bị mất sau một vòng đồng bộ (đo được: mất 32/71 tài sản và đáp án của
 * 6 câu trên đề Toán MathType thật). Hàm này ghép ở CẢ BA CẤP:
 * thân câu (images, stemTables, stemRichHtml, OMML/LaTeX), từng phương án
 * (images, richHtml) và từng ý con (images, richHtml) — khớp theo
 * (part, displayIndex) rồi theo originalLabel/vị trí.
 */
export function mergeRichMetadataFromExistingQuestions(
  parsedList: ExamQuestion[],
  existingList: ExamQuestion[]
): ExamQuestion[] {
  return parsedList.map((pq, idx) => {
    const matched =
      existingList.find(
        (eq) => eq.part === pq.part && eq.displayIndex === pq.displayIndex
      ) || existingList[idx];
    if (!matched) return pq;

    const mergedOptions = pq.options?.map((po, oi) => {
      const mo =
        matched.options?.find((o) => o.originalLabel === po.originalLabel) ||
        matched.options?.[oi];
      if (!mo) return po;
      return {
        ...po,
        images:
          po.images && po.images.length > 0 ? po.images : mo.images,
        inlineImages:
          po.images && po.images.length > 0 ? po.inlineImages : mo.inlineImages,
        richHtml: po.richHtml || mo.richHtml,
      };
    });

    const mergedSubItems = pq.subItems?.map((ps, si) => {
      const ms =
        matched.subItems?.find((s) => s.originalLabel === ps.originalLabel) ||
        matched.subItems?.[si];
      if (!ms) return ps;
      return {
        ...ps,
        images:
          ps.images && ps.images.length > 0 ? ps.images : ms.images,
        inlineImages:
          ps.images && ps.images.length > 0 ? ps.inlineImages : ms.inlineImages,
        richHtml: ps.richHtml || ms.richHtml,
      };
    });

    return {
      ...pq,
      id: matched.id || pq.id,
      bloomLevel: matched.bloomLevel || pq.bloomLevel,
      hasImage: Boolean(
        (pq.images && pq.images.length > 0) ||
          (matched.images && matched.images.length > 0)
      ),
      images:
        pq.images && pq.images.length > 0 ? pq.images : matched.images,
      stemInlineImages:
        pq.images && pq.images.length > 0
          ? pq.stemInlineImages
          : matched.stemInlineImages,
      answerConflictNote: pq.answerConflictNote || matched.answerConflictNote,
      stemTables:
        pq.stemTables && pq.stemTables.length > 0
          ? pq.stemTables
          : matched.stemTables,
      stemRichHtml: pq.stemRichHtml || matched.stemRichHtml,
      rawFormulaOmmlXml: pq.rawFormulaOmmlXml || matched.rawFormulaOmmlXml,
      formulaLatex: pq.formulaLatex || matched.formulaLatex,
      options: mergedOptions,
      subItems: mergedSubItems,
    };
  });
}

/**
 * Trích xuất văn bản tiếng Việt từ tệp nhị phân Word 97-2003 (.doc OLE2) hoặc RTF
 */
function extractTextFromLegacyDocBuffer(arrayBuffer: ArrayBuffer): string {
  const bytes = new Uint8Array(arrayBuffer);

  // 1. Kiểm tra định dạng RTF ({\rtf1...)
  const asciiHeader = new TextDecoder('ascii').decode(bytes.slice(0, 64));
  if (asciiHeader.trimStart().startsWith('{\\rtf')) {
    const rawRtf = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    return rawRtf
      .replace(/\\par\b|\\line\b/g, '\n')
      .replace(/\\tab\b/g, '\t')
      .replace(/\\u(-?\d+)\??/g, (_, code) => {
        const num = parseInt(code, 10);
        return String.fromCharCode(num < 0 ? num + 65536 : num);
      })
      .replace(/\\'[0-9a-fA-F]{2}/g, '')
      .replace(/\\[a-zA-Z]+\d*\s?/g, '')
      .replace(/[{}]/g, '');
  }

  // 2. Quét luồng văn bản UTF-16LE (chuẩn lưu trữ tiếng Việt của Word 97-2003 .doc)
  const utf16Chunks: string[] = [];
  let currentChars: number[] = [];

  const isPrintableVnChar = (code: number): boolean => {
    if (code === 0x09 || code === 0x0a || code === 0x0d) return true;
    if (code >= 0x20 && code <= 0x7e) return true;
    if (code >= 0x00c0 && code <= 0x024f) return true;
    if (code >= 0x1e00 && code <= 0x1eff) return true;
    if (code >= 0x2010 && code <= 0x22ff) return true;
    return false;
  };

  for (let i = 0; i + 1 < bytes.length; i += 2) {
    const code = bytes[i] | (bytes[i + 1] << 8);
    if (isPrintableVnChar(code)) {
      currentChars.push(code === 0x0d ? 0x0a : code);
    } else {
      if (currentChars.length >= 16) {
        const chunk = String.fromCharCode(...currentChars);
        if (/(?:Câu|PHẦN|Bài|[A-D]\s*[.:)])/i.test(chunk)) {
          utf16Chunks.push(chunk);
        }
      }
      currentChars = [];
    }
  }
  if (currentChars.length >= 16) {
    const chunk = String.fromCharCode(...currentChars);
    if (/(?:Câu|PHẦN|Bài|[A-D]\s*[.:)])/i.test(chunk)) {
      utf16Chunks.push(chunk);
    }
  }

  if (utf16Chunks.length > 0) {
    return utf16Chunks.join('\n');
  }

  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

/**
 * Phân tích File Word (.docx / .doc / văn bản) theo cấu trúc chuẩn THPT 2025 (Đa tầng chống lỗi 100%):
 * - Tầng 1: OpenXML DOMParser (nhận diện gạch chân <w:u>, tô đỏ <w:color>, auto-numbering, bảng biểu, OMML, hình ảnh)
 * - Tầng 2: Pure-Regex XML Parser (chống lỗi <parsererror> khi tệp Word có namespace lạ từ WPS / PDF2Word)
 * - Tầng 3: Mammoth HTML & RawText Extractor (giữ nguyên thẻ <u> gạch chân và nội dung mọi định dạng .docx)
 * - Tầng 4: Bộ giải mã .doc (Word 97-2003 UTF-16LE), RTF và HTML
 */
export async function parseDocxExamFile(
  file: File,
  resetPerPart = true
): Promise<ExamQuestion[]> {
  clearHollowGapHealWarnings();
  const arrayBuffer = await file.arrayBuffer();
  const headerBytes = new Uint8Array(arrayBuffer.slice(0, 4));
  const isZipArchive =
    headerBytes.length >= 4 &&
    headerBytes[0] === 0x50 &&
    headerBytes[1] === 0x4b &&
    headerBytes[2] === 0x03 &&
    headerBytes[3] === 0x04;

  // TẦNG 1 & 2: Đọc cấu trúc OpenXML (.docx) qua JSZip
  try {
    const zip = await JSZip.loadAsync(arrayBuffer);
    const docXmlFile =
      zip.file('word/document.xml') ||
      zip.file(/^word[\\/]document.*\.xml$/i)[0];

    if (docXmlFile) {
      const [mediaMap, numberingCtx, oleEmbeddingsMap, xmlString] = await Promise.all([
        loadMediaRelationships(zip).catch(
          () => new Map<string, { dataUrl: string; fileName: string }>()
        ),
        loadDocxNumberingContext(zip).catch(() => undefined),
        loadOleEmbeddingsMap(zip).catch(() => new Map<string, string>()),
        docXmlFile.async('string'),
      ]);

      const paragraphs = extractParagraphsFromDocxXml(
        xmlString,
        mediaMap,
        numberingCtx,
        oleEmbeddingsMap
      );
      const rawQuestions = buildQuestionsFromParsedParagraphs(paragraphs, resetPerPart);
      const parsedQuestions = normalizeAllQuestionsStrictFourOptions(rawQuestions, resetPerPart);

      const finalizeQuestionsWithEnhancedImages = async (
        qList: ExamQuestion[]
      ): Promise<ExamQuestion[]> => {
        const tagged = assignDeterministicImageTagsToQuestions(qList);
        return Promise.all(
          tagged.map(async (q) => {
            if (!q.images || q.images.length === 0) return q;
            const enhancedImgs = await Promise.all(
              q.images.map(async (img, idx) => {
                const processed = await enhanceAndCropExamImage(
                  img.dataUrl,
                  q.displayIndex,
                  img.fileName
                );
                const suffix = q.images && q.images.length > 1 ? `_${idx + 1}` : '';
                const tagId = `[HINH_ANH_CAU_${q.displayIndex}${suffix}]`;
                // KHUÔN CỠ ẢNH CHUNG MỌI MÔN (thầy chốt 20/11/2026): khâu xử lý
                // ảnh KHÔNG được phóng ảnh raster (đồ thị/sơ đồ/bảng dạng ảnh)
                // TO HƠN kích thước hiển thị gốc trong file nguồn (wp:extent) —
                // đường cũ tính bề rộng từ số pixel làm đồ thị bung to hơn hẳn
                // đề gốc. Extent gốc đóng vai trò TRẦN: bản đã cắt viền trắng
                // nhỏ hơn thì giữ bản gọn đó (không kéo giãn lại cho tốn trang).
                // Riêng ảnh SVG (công thức MathType) giữ nguyên đường cũ (kích
                // thước nội tại của SVG), chỉ khi khâu xử lý trả khung mặc định
                // lỗi mới giữ kích thước gốc như trước.
                const processedIsFallbackDefault =
                  processed.widthTwips === 4200 && processed.heightTwips === 2600;
                const hasSourceExtent =
                  Boolean(img.widthTwips && img.widthTwips > 0) &&
                  Boolean(img.aspectRatio && img.aspectRatio > 0.05);
                const isSvgImage = (img.dataUrl || '').startsWith(
                  'data:image/svg+xml'
                );
                const keepOriginalSize =
                  hasSourceExtent && (processedIsFallbackDefault || !isSvgImage);
                const finalWidthTwips = keepOriginalSize
                  ? processedIsFallbackDefault
                    ? (img.widthTwips as number)
                    : Math.min(img.widthTwips as number, processed.widthTwips)
                  : processed.widthTwips;
                const finalAspect = keepOriginalSize
                  ? processedIsFallbackDefault
                    ? (img.aspectRatio as number)
                    : processed.aspectRatio
                  : processed.aspectRatio;
                const finalHeightTwips = Math.max(
                  160,
                  Math.round(finalWidthTwips / Math.max(0.1, finalAspect))
                );
                return {
                  ...img,
                  dataUrl: processed.dataUrl,
                  widthTwips: finalWidthTwips,
                  heightTwips: finalHeightTwips,
                  aspectRatio: finalAspect,
                  tagId,
                  dpi: 300,
                };
              })
            );
            return {
              ...q,
              hasImage: true,
              images: enhancedImgs,
            };
          })
        );
      };

      if (parsedQuestions.length > 1) {
        return finalizeQuestionsWithEnhancedImages(parsedQuestions);
      }

      const regexParagraphs = extractParagraphsFromDocxXmlRegex(xmlString, mediaMap);
      const regexQuestions = normalizeAllQuestionsStrictFourOptions(
        buildQuestionsFromParsedParagraphs(regexParagraphs, resetPerPart),
        resetPerPart
      );
      if (regexQuestions.length > parsedQuestions.length) {
        return finalizeQuestionsWithEnhancedImages(regexQuestions);
      }
      if (parsedQuestions.length > 0) {
        return finalizeQuestionsWithEnhancedImages(parsedQuestions);
      }
    }
  } catch {
    // Chuyển sang tầng Mammoth / Legacy .doc nếu không phải chuẩn ZIP thông thường
  }

  // TẦNG 3: Sử dụng Mammoth.js (Trích xuất HTML có giữ thẻ <u> gạch chân + ảnh base64 + Raw Text)
  try {
    const [htmlResult, rawTextResult] = await Promise.all([
      mammoth.convertToHtml(
        { arrayBuffer },
        {
          styleMap: ['u => u', 'b => b', 'i => i'],
        }
      ),
      mammoth.extractRawText({ arrayBuffer }),
    ]);

    const htmlStr = htmlResult.value || '';
    const plainStr = rawTextResult.value || '';

    if (htmlStr.trim() || plainStr.trim()) {
      const fromMammoth = parseClipboardHtmlToExamQuestions(
        htmlStr,
        plainStr,
        resetPerPart
      );
      if (fromMammoth.length > 0) {
        return fromMammoth;
      }
    }
  } catch {
    // Chuyển sang tầng 4 nếu Mammoth không đọc được
  }

  // TẦNG 4: Đọc tệp Word 97-2003 (.doc OLE2 UTF-16LE), RTF, HTML hoặc Văn bản thuần (Không áp dụng trên file nén ZIP .docx nhị phân)
  if (!isZipArchive) {
    try {
      const rawText = await file.text();
      if (/<html|<body|<p\b|<div\b|<table\b/i.test(rawText)) {
        const fromHtml = parseClipboardHtmlToExamQuestions(rawText, rawText, resetPerPart);
        if (fromHtml.length > 0) return fromHtml;
      }

      const legacyExtracted = extractTextFromLegacyDocBuffer(arrayBuffer);
      if (legacyExtracted && legacyExtracted.trim().length > 0) {
        const fromLegacy = parseRawTextToExamQuestions(legacyExtracted, resetPerPart);
        if (fromLegacy.length > 0) return fromLegacy;
      }

      if (rawText && rawText.trim().length > 0) {
        const fromPlain = parseRawTextToExamQuestions(rawText, resetPerPart);
        if (fromPlain.length > 0) return fromPlain;
      }
    } catch {
      // Bỏ qua lỗi đọc dự phòng
    }
  }

  throw new Error(
    'Không thể đọc nội dung tệp. Nếu tệp đang ở định dạng Word 97-2003 (.doc) bị mã hóa, vui lòng lưu lại dưới dạng Word (.docx) hoặc Copy & Dán (Ctrl+V) trực tiếp vào khung Trang Word A4.'
  );
}

