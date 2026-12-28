/**
 * Vẽ lại biểu đồ Word gốc (word/charts/chart*.xml — DrawingML Chart) thành SVG
 * từ dữ liệu cache (c:strCache / c:numCache) nằm ngay trong file .docx.
 *
 * Lý do tồn tại: biểu đồ chèn bằng Insert > Chart trong Word KHÔNG phải ảnh
 * (không có a:blip, không có file trong word/media) mà là một graphicFrame
 * chứa <c:chart r:id="..."/> trỏ tới word/charts/chartN.xml. Bộ đọc đề chỉ
 * bắt blip/imagedata nên biểu đồ rơi mất khỏi câu hỏi khi trộn. Hàm này dựng
 * lại biểu đồ thành ảnh SVG (cột / cột ngang / đường / kết hợp 2 trục / tròn)
 * giữ nguyên tiêu đề, tên chuỗi, nhãn, số liệu, màu chuỗi và thang trục gốc,
 * để biểu đồ đi theo đúng câu hỏi như một ảnh đính kèm bình thường.
 */

interface ChartSeries {
  name: string;
  cats: string[];
  vals: number[];
  color: string;
  showVal: boolean;
  plotType: string;
  barDir: string;
  grouping: string;
  valAxId: string;
}

interface ValAxis {
  id: string;
  min?: number;
  max?: number;
  majorUnit?: number;
  title: string;
  pos: string;
  deleted: boolean;
}

const PALETTE = ['2E75B6', 'ED7D31', '548235', 'BF8F00', '7030A0', 'C00000', '2E9CCA', '7F6000'];

function local(el: Element): string {
  return (el.localName || el.nodeName.replace(/^.*:/, '')).toLowerCase();
}
function children(el: Element, name: string): Element[] {
  const out: Element[] = [];
  for (let i = 0; i < el.childNodes.length; i++) {
    const c = el.childNodes[i] as Element;
    if (c.tagName && local(c) === name) out.push(c);
  }
  return out;
}
function child(el: Element, name: string): Element | null {
  return children(el, name)[0] || null;
}
function descendants(el: Element, name: string): Element[] {
  const out: Element[] = [];
  const all = el.getElementsByTagName('*');
  for (let i = 0; i < all.length; i++) if (local(all[i]) === name) out.push(all[i]);
  return out;
}
function cacheValues(el: Element | null): string[] {
  if (!el) return [];
  return descendants(el, 'v').map((v) => (v.textContent || '').trim());
}
function titleText(el: Element | null): string {
  if (!el) return '';
  return descendants(el, 't')
    .map((t) => t.textContent || '')
    .join('')
    .trim();
}
function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
function fmtNum(v: number): string {
  if (!isFinite(v)) return '';
  const rounded = Math.round(v * 100) / 100;
  let s = String(rounded);
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  s = s.replace('.', ',');
  // Chèn dấu chấm ngăn nghìn cho số nguyên lớn (4317 -> 4.317)
  const [intPart, decPart] = s.split(',');
  const neg = intPart.startsWith('-');
  const digits = neg ? intPart.slice(1) : intPart;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return (neg ? '-' : '') + grouped + (decPart ? ',' + decPart : '');
}
function niceCeil(v: number): number {
  if (v <= 0) return 1;
  const pow = Math.pow(10, Math.floor(Math.log10(v)));
  const n = v / pow;
  const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
  return step * pow;
}

export function renderWordChartToSvgDataUrl(chartXml: string): string | null {
  try {
    const doc = new DOMParser().parseFromString(chartXml, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length > 0) return null;

    const chartEl = descendants(doc.documentElement, 'chart')[0] || doc.documentElement;
    const plotArea = descendants(chartEl, 'plotarea')[0];
    if (!plotArea) return null;

    // Tiêu đề biểu đồ: <c:title> trực tiếp dưới <c:chart> (không phải trong trục)
    let chartTitle = '';
    for (const t of children(chartEl, 'title')) {
      chartTitle = titleText(t);
      if (chartTitle) break;
    }

    // Trục giá trị
    const valAxes = new Map<string, ValAxis>();
    let catAxisTitle = '';
    for (const ax of descendants(plotArea, 'valax')) {
      const id = child(ax, 'axid')?.getAttribute('val') || '';
      const scaling = child(ax, 'scaling');
      const min = scaling ? child(scaling, 'min')?.getAttribute('val') : null;
      const max = scaling ? child(scaling, 'max')?.getAttribute('val') : null;
      valAxes.set(id, {
        id,
        min: min != null ? parseFloat(min) : undefined,
        max: max != null ? parseFloat(max) : undefined,
        majorUnit: (() => {
          const m = child(ax, 'majorunit')?.getAttribute('val');
          return m != null ? parseFloat(m) : undefined;
        })(),
        title: titleText(child(ax, 'title')),
        pos: child(ax, 'axpos')?.getAttribute('val') || 'l',
        deleted: child(ax, 'delete')?.getAttribute('val') === '1',
      });
    }
    for (const ax of descendants(plotArea, 'catax')) {
      if (child(ax, 'delete')?.getAttribute('val') === '1') continue;
      const t = titleText(child(ax, 'title'));
      if (t) {
        catAxisTitle = t;
        break;
      }
    }

    // Các chuỗi dữ liệu theo từng plot (bar/line/area/pie...)
    const series: ChartSeries[] = [];
    const plotTypes = ['barchart', 'linechart', 'areachart', 'piechart', 'doughnutchart', 'scatterchart'];
    for (let i = 0; i < plotArea.childNodes.length; i++) {
      const plot = plotArea.childNodes[i] as Element;
      if (!plot.tagName || !plotTypes.includes(local(plot))) continue;
      const plotType = local(plot);
      const barDir = child(plot, 'bardir')?.getAttribute('val') || 'col';
      const grouping = child(plot, 'grouping')?.getAttribute('val') || 'clustered';
      const axIds = children(plot, 'axid').map((a) => a.getAttribute('val') || '');
      const valAxId = axIds.find((id) => valAxes.has(id)) || axIds[1] || axIds[0] || '';
      const plotShowVal = (() => {
        const d = child(plot, 'dlbls');
        return d ? child(d, 'showval')?.getAttribute('val') === '1' : false;
      })();

      for (const ser of children(plot, 'ser')) {
        const tx = child(ser, 'tx');
        let name = cacheValues(tx)[0] || titleText(tx) || '';
        const cats = cacheValues(child(ser, 'cat'));
        const vals = cacheValues(child(ser, 'val')).map((v) => parseFloat(v));
        if (vals.length === 0 || vals.every((v) => isNaN(v))) continue;
        if (!name) name = `Chuỗi ${series.length + 1}`;
        // Màu chuỗi: srgbClr đầu tiên trong spPr của chính chuỗi
        let color = '';
        const spPr = child(ser, 'sppr');
        if (spPr) {
          const clr = descendants(spPr, 'srgbclr')[0];
          if (clr) color = clr.getAttribute('val') || '';
        }
        if (!/^[0-9A-Fa-f]{6}$/.test(color)) color = PALETTE[series.length % PALETTE.length];
        const serDlbls = child(ser, 'dlbls');
        const showVal = serDlbls
          ? child(serDlbls, 'showval')?.getAttribute('val') === '1'
          : plotShowVal;
        series.push({
          name,
          cats,
          vals,
          color: color.toUpperCase(),
          showVal,
          plotType,
          barDir,
          grouping,
          valAxId,
        });
      }
    }
    if (series.length === 0) return null;

    const cats =
      series.find((s) => s.cats.length > 0)?.cats ||
      series[0].vals.map((_, i) => String(i + 1));
    const nCat = Math.max(cats.length, ...series.map((s) => s.vals.length));

    const W = 960;
    const isPie = series[0].plotType === 'piechart' || series[0].plotType === 'doughnutchart';
    const isHorizontal =
      !isPie && series.some((s) => s.plotType === 'barchart' && s.barDir === 'bar');
    const H = isPie ? 460 : isHorizontal ? Math.max(380, 120 + nCat * 72) : 440;

    const parts: string[] = [];
    parts.push(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`
    );
    parts.push(`<rect x="0" y="0" width="${W}" height="${H}" fill="#FFFFFF"/>`);
    const font = `font-family="Times New Roman, serif"`;
    if (chartTitle) {
      parts.push(
        `<text x="${W / 2}" y="30" text-anchor="middle" font-size="21" font-weight="bold" fill="#262626" ${font}>${esc(chartTitle)}</text>`
      );
    }

    if (isPie) {
      const vals = series[0].vals;
      const total = vals.reduce((a, v) => a + Math.max(0, v), 0) || 1;
      const cx = 330;
      const cy = H / 2 + 16;
      const r = Math.min(170, H / 2 - 60);
      const inner = series[0].plotType === 'doughnutchart' ? r * 0.52 : 0;
      let angle = -Math.PI / 2;
      vals.forEach((v, i) => {
        const frac = Math.max(0, v) / total;
        const a2 = angle + frac * Math.PI * 2;
        const x1 = cx + r * Math.cos(angle);
        const y1 = cy + r * Math.sin(angle);
        const x2 = cx + r * Math.cos(a2);
        const y2 = cy + r * Math.sin(a2);
        const large = frac > 0.5 ? 1 : 0;
        const color = '#' + PALETTE[i % PALETTE.length];
        if (inner > 0) {
          const ix1 = cx + inner * Math.cos(angle);
          const iy1 = cy + inner * Math.sin(angle);
          const ix2 = cx + inner * Math.cos(a2);
          const iy2 = cy + inner * Math.sin(a2);
          parts.push(
            `<path d="M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} L ${ix2.toFixed(1)} ${iy2.toFixed(1)} A ${inner} ${inner} 0 ${large} 0 ${ix1.toFixed(1)} ${iy1.toFixed(1)} Z" fill="${color}" stroke="#FFFFFF" stroke-width="2"/>`
          );
        } else {
          parts.push(
            `<path d="M ${cx} ${cy} L ${x1.toFixed(1)} ${y1.toFixed(1)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z" fill="${color}" stroke="#FFFFFF" stroke-width="2"/>`
          );
        }
        if (series[0].showVal && frac > 0.03) {
          const mid = (angle + a2) / 2;
          const lr = inner > 0 ? (r + inner) / 2 : r * 0.66;
          parts.push(
            `<text x="${(cx + lr * Math.cos(mid)).toFixed(1)}" y="${(cy + lr * Math.sin(mid) + 6).toFixed(1)}" text-anchor="middle" font-size="17" font-weight="bold" fill="#FFFFFF" ${font}>${esc(fmtNum(v))}</text>`
          );
        }
        angle = a2;
      });
      cats.forEach((c, i) => {
        const y = 96 + i * 34;
        parts.push(
          `<rect x="580" y="${y - 15}" width="20" height="20" fill="#${PALETTE[i % PALETTE.length]}"/>` +
            `<text x="610" y="${y + 2}" font-size="19" fill="#262626" ${font}>${esc(c)}</text>`
        );
      });
      parts.push('</svg>');
      return svgToDataUrl(parts.join(''));
    }

    // Thang trục cho từng trục giá trị (trục chính + trục phụ nếu có)
    const axisScale = (axId: string): { min: number; max: number; major: number; axis?: ValAxis } => {
      const axis = valAxes.get(axId);
      const sers = series.filter((s) => s.valAxId === axId);
      const stacked = sers.some(
        (s) => s.grouping === 'stacked' || s.grouping === 'percentstacked'
      );
      let dataMax = 0;
      let dataMin = 0;
      if (stacked) {
        for (let i = 0; i < nCat; i++) {
          const sum = sers.reduce((a, s) => a + Math.max(0, s.vals[i] || 0), 0);
          dataMax = Math.max(dataMax, sum);
        }
      } else {
        for (const s of sers)
          for (const v of s.vals) {
            dataMax = Math.max(dataMax, v);
            dataMin = Math.min(dataMin, v);
          }
      }
      const min = axis?.min != null && isFinite(axis.min) ? axis.min : Math.min(0, dataMin);
      let max =
        axis?.max != null && isFinite(axis.max) && axis.max > min
          ? axis.max
          : niceCeil(dataMax * 1.08);
      if (max <= min) max = min + 1;
      let major =
        axis?.majorUnit != null && isFinite(axis.majorUnit) && axis.majorUnit > 0
          ? axis.majorUnit
          : niceCeil((max - min) / 5);
      if ((max - min) / major > 12) major = niceCeil((max - min) / 6);
      return { min, max, major, axis };
    };
    const scales = new Map<string, ReturnType<typeof axisScale>>();
    for (const s of series) if (!scales.has(s.valAxId)) scales.set(s.valAxId, axisScale(s.valAxId));
    const primaryAxId = series[0].valAxId;
    const primary = scales.get(primaryAxId)!;
    const secondaryEntry = [...scales.entries()].find(([id]) => id !== primaryAxId);
    const secondary = secondaryEntry ? secondaryEntry[1] : null;

    const legendH = series.length > 1 ? 34 : 0;
    const top = (chartTitle ? 52 : 22) + legendH;
    const left = 92;
    const right = W - (secondary ? 92 : 36);
    const bottom = H - 58;
    const plotW = right - left;
    const plotH = bottom - top;

    // Chú giải chuỗi
    if (series.length > 1) {
      const widths = series.map((s) => 34 + s.name.length * 8.2);
      const totalW = widths.reduce((a, w) => a + w, 0);
      const scale = totalW > plotW ? plotW / totalW : 1;
      let lx = left + (plotW - totalW * scale) / 2;
      series.forEach((s, i) => {
        parts.push(
          `<rect x="${lx.toFixed(1)}" y="${top - legendH + 4}" width="22" height="14" fill="#${s.color}"/>` +
            `<text x="${(lx + 28).toFixed(1)}" y="${top - legendH + 17}" font-size="${scale < 1 ? 15 : 17}" fill="#262626" ${font}>${esc(s.name)}</text>`
        );
        lx += widths[i] * scale;
      });
    }

    const ticks = (sc: { min: number; max: number; major: number }): number[] => {
      const out: number[] = [];
      for (let v = sc.min; v <= sc.max + sc.major * 0.001; v += sc.major) {
        out.push(Math.round(v * 1e6) / 1e6);
        if (out.length > 16) break;
      }
      return out;
    };

    if (!isHorizontal) {
      // Lưới ngang + nhãn trục chính (trái) và trục phụ (phải)
      for (const v of ticks(primary)) {
        const y = bottom - ((v - primary.min) / (primary.max - primary.min)) * plotH;
        parts.push(
          `<line x1="${left}" y1="${y.toFixed(1)}" x2="${right}" y2="${y.toFixed(1)}" stroke="#D9D9D9" stroke-width="1"/>` +
            `<text x="${left - 8}" y="${(y + 6).toFixed(1)}" text-anchor="end" font-size="17" fill="#404040" ${font}>${esc(fmtNum(v))}</text>`
        );
      }
      if (secondary) {
        for (const v of ticks(secondary)) {
          const y = bottom - ((v - secondary.min) / (secondary.max - secondary.min)) * plotH;
          parts.push(
            `<text x="${right + 8}" y="${(y + 6).toFixed(1)}" font-size="17" fill="#404040" ${font}>${esc(fmtNum(v))}</text>`
          );
        }
      }
      parts.push(
        `<line x1="${left}" y1="${top}" x2="${left}" y2="${bottom}" stroke="#595959" stroke-width="1.5"/>` +
          `<line x1="${left}" y1="${bottom}" x2="${right}" y2="${bottom}" stroke="#595959" stroke-width="1.5"/>`
      );
      if (secondary)
        parts.push(
          `<line x1="${right}" y1="${top}" x2="${right}" y2="${bottom}" stroke="#595959" stroke-width="1.5"/>`
        );

      const groupW = plotW / nCat;
      const barSeries = series.filter((s) => s.plotType === 'barchart');
      const stacked = barSeries.some(
        (s) => s.grouping === 'stacked' || s.grouping === 'percentstacked'
      );
      const nBar = stacked ? 1 : Math.max(1, barSeries.length);
      const barW = Math.min(86, (groupW * 0.72) / nBar);

      // Cột
      const stackBase = new Array(nCat).fill(0);
      barSeries.forEach((s, si) => {
        const sc = scales.get(s.valAxId)!;
        const yOf = (v: number) => bottom - ((v - sc.min) / (sc.max - sc.min)) * plotH;
        s.vals.forEach((v, i) => {
          if (isNaN(v)) return;
          const cxGroup = left + groupW * (i + 0.5);
          const x = stacked
            ? cxGroup - barW / 2
            : cxGroup - (barW * nBar) / 2 + si * barW;
          const base = stacked ? stackBase[i] : Math.max(sc.min, 0);
          const yTop = yOf(base + v);
          const yBase = yOf(base);
          parts.push(
            `<rect x="${x.toFixed(1)}" y="${Math.min(yTop, yBase).toFixed(1)}" width="${(barW - 3).toFixed(1)}" height="${Math.abs(yBase - yTop).toFixed(1)}" fill="#${s.color}" stroke="#404040" stroke-width="0.7"/>`
          );
          if (s.showVal) {
            parts.push(
              `<text x="${(x + (barW - 3) / 2).toFixed(1)}" y="${(Math.min(yTop, yBase) - 6).toFixed(1)}" text-anchor="middle" font-size="17" font-weight="bold" fill="#262626" ${font}>${esc(fmtNum(v))}</text>`
            );
          }
          if (stacked) stackBase[i] += v;
        });
      });

      // Đường / vùng
      for (const s of series.filter(
        (x) => x.plotType === 'linechart' || x.plotType === 'areachart'
      )) {
        const sc = scales.get(s.valAxId)!;
        const pts = s.vals.map((v, i) => ({
          x: left + groupW * (i + 0.5),
          y: bottom - ((v - sc.min) / (sc.max - sc.min)) * plotH,
          v,
        }));
        if (s.plotType === 'areachart' && pts.length > 1) {
          const d =
            `M ${pts[0].x.toFixed(1)} ${bottom} ` +
            pts.map((p) => `L ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ') +
            ` L ${pts[pts.length - 1].x.toFixed(1)} ${bottom} Z`;
          parts.push(`<path d="${d}" fill="#${s.color}" fill-opacity="0.45" stroke="#${s.color}" stroke-width="2.5"/>`);
        } else if (pts.length > 1) {
          parts.push(
            `<polyline points="${pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')}" fill="none" stroke="#${s.color}" stroke-width="3.5"/>`
          );
        }
        for (const p of pts) {
          parts.push(
            `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="6" fill="#${s.color}" stroke="#FFFFFF" stroke-width="2"/>`
          );
          if (s.showVal) {
            parts.push(
              `<text x="${p.x.toFixed(1)}" y="${(p.y - 13).toFixed(1)}" text-anchor="middle" font-size="17" font-weight="bold" fill="#262626" ${font}>${esc(fmtNum(p.v))}</text>`
            );
          }
        }
      }

      // Nhãn hạng mục
      cats.slice(0, nCat).forEach((c, i) => {
        const x = left + groupW * (i + 0.5);
        parts.push(
          `<text x="${x.toFixed(1)}" y="${bottom + 26}" text-anchor="middle" font-size="18" fill="#262626" ${font}>${esc(c)}</text>`
        );
      });
      if (catAxisTitle) {
        parts.push(
          `<text x="${left + plotW / 2}" y="${H - 8}" text-anchor="middle" font-size="18" font-style="italic" fill="#404040" ${font}>${esc(catAxisTitle)}</text>`
        );
      }
      // Tên trục giá trị
      const yTitle = primary.axis?.title || '';
      if (yTitle) {
        parts.push(
          `<text x="24" y="${top + plotH / 2}" text-anchor="middle" font-size="18" font-style="italic" fill="#404040" transform="rotate(-90 24 ${top + plotH / 2})" ${font}>${esc(yTitle)}</text>`
        );
      }
      const y2Title = secondary?.axis?.title || '';
      if (y2Title) {
        parts.push(
          `<text x="${W - 22}" y="${top + plotH / 2}" text-anchor="middle" font-size="18" font-style="italic" fill="#404040" transform="rotate(90 ${W - 22} ${top + plotH / 2})" ${font}>${esc(y2Title)}</text>`
        );
      }
    } else {
      // Cột ngang: hạng mục ở trục dọc (thứ tự gốc từ trên xuống), giá trị trục ngang
      const hLeft = 178;
      const hRight = W - 92;
      const hPlotW = hRight - hLeft;
      for (const v of ticks(primary)) {
        const x = hLeft + ((v - primary.min) / (primary.max - primary.min)) * hPlotW;
        parts.push(
          `<line x1="${x.toFixed(1)}" y1="${top}" x2="${x.toFixed(1)}" y2="${bottom}" stroke="#D9D9D9" stroke-width="1"/>` +
            `<text x="${x.toFixed(1)}" y="${bottom + 26}" text-anchor="middle" font-size="17" fill="#404040" ${font}>${esc(fmtNum(v))}</text>`
        );
      }
      parts.push(
        `<line x1="${hLeft}" y1="${top}" x2="${hLeft}" y2="${bottom}" stroke="#595959" stroke-width="1.5"/>` +
          `<line x1="${hLeft}" y1="${bottom}" x2="${hRight}" y2="${bottom}" stroke="#595959" stroke-width="1.5"/>`
      );
      const groupH = plotH / nCat;
      const barSeries = series.filter((s) => s.plotType === 'barchart');
      const stacked = barSeries.some(
        (s) => s.grouping === 'stacked' || s.grouping === 'percentstacked'
      );
      const nBar = stacked ? 1 : Math.max(1, barSeries.length);
      const barH = Math.min(30, (groupH * 0.76) / nBar);
      const stackBase = new Array(nCat).fill(0);
      barSeries.forEach((s, si) => {
        const sc = scales.get(s.valAxId)!;
        const xOf = (v: number) => hLeft + ((v - sc.min) / (sc.max - sc.min)) * hPlotW;
        s.vals.forEach((v, i) => {
          if (isNaN(v)) return;
          const cyGroup = top + groupH * (i + 0.5);
          const y = stacked
            ? cyGroup - barH / 2
            : cyGroup - (barH * nBar) / 2 + si * barH;
          const base = stacked ? stackBase[i] : Math.max(sc.min, 0);
          const x0 = xOf(base);
          const x1 = xOf(base + v);
          parts.push(
            `<rect x="${Math.min(x0, x1).toFixed(1)}" y="${y.toFixed(1)}" width="${Math.abs(x1 - x0).toFixed(1)}" height="${(barH - 2).toFixed(1)}" fill="#${s.color}" stroke="#404040" stroke-width="0.7"/>`
          );
          if (s.showVal) {
            parts.push(
              `<text x="${(Math.max(x0, x1) + 6).toFixed(1)}" y="${(y + barH / 2 + 6).toFixed(1)}" font-size="16" font-weight="bold" fill="#262626" ${font}>${esc(fmtNum(v))}</text>`
            );
          }
          if (stacked) stackBase[i] += v;
        });
      });
      cats.slice(0, nCat).forEach((c, i) => {
        const y = top + groupH * (i + 0.5) + 6;
        parts.push(
          `<text x="${hLeft - 10}" y="${y.toFixed(1)}" text-anchor="end" font-size="18" fill="#262626" ${font}>${esc(c)}</text>`
        );
      });
      const xTitle = primary.axis?.title || '';
      if (xTitle) {
        parts.push(
          `<text x="${hLeft + hPlotW / 2}" y="${H - 8}" text-anchor="middle" font-size="18" font-style="italic" fill="#404040" ${font}>${esc(xTitle)}</text>`
        );
      }
      if (catAxisTitle) {
        parts.push(
          `<text x="24" y="${top + plotH / 2}" text-anchor="middle" font-size="18" font-style="italic" fill="#404040" transform="rotate(-90 24 ${top + plotH / 2})" ${font}>${esc(catAxisTitle)}</text>`
        );
      }
    }

    parts.push('</svg>');
    return svgToDataUrl(parts.join(''));
  } catch {
    return null;
  }
}

function svgToDataUrl(svg: string): string {
  const bytes = new TextEncoder().encode(svg);
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}
