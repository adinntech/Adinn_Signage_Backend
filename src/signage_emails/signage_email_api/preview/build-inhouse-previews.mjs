// Static HTML previews of the inhouse allowance mails and the vendor payment mails (part release, balance, extra amount, excess) with sample data.
// Vendor payment mirrors templates/signage_vendor_payment_request.php.
// Run:  node src/signage_emails/signage_email_api/preview/build-inhouse-previews.mjs
// JS mirror of templates/signage_inhouse_allowance_request.php (release plan) and templates/signage_inhouse_balance_request.php.
// Keep the numbers logic and the layout in step with those two PHP files.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const out = dirname(fileURLToPath(import.meta.url));
const F = "'Montserrat','Segoe UI',Arial,Helvetica,sans-serif";
const INK = '#222222', MUTED = '#666666', ACCENT = '#d71920', NAVY = '#111111';
const LOGO = 'https://adinnroadshows.com/images/logo/AdinnLogo.png';
const IMG = '../templates/Images';
const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');

// ₹ with Indian grouping and two decimals (same as inr() in the PHP templates)
const inr = (v) => {
  const n = Math.round((Number(v) + Number.EPSILON) * 100) / 100, neg = n < 0;
  const [i, d] = Math.abs(n).toFixed(2).split('.');
  const last = i.slice(-3), rest = i.length > 3 ? i.slice(0, -3) : '';
  return (neg ? '-' : '') + '₹' + (rest ? rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',') + ',' : '') + last + '.' + d;
};

const hello = () => para('Dear Finance Team,');
const closing = () => '';
const start = (title, sub = '', requestId = '') =>
  `<!doctype html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link href="https://fonts.googleapis.com/css2?family=Montserrat:wght@400;500;600;700&display=swap" rel="stylesheet"><title>${esc(title)} (preview)</title></head>` +
  `<body style="margin:0;padding:0;background:#f2f2f2;font-family:${F};color:${INK}"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f2f2"><tr><td align="center" style="padding:20px 8px">` +
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:700px;background:#ffffff;border:1px solid #dddddd;border-radius:10px;overflow:hidden">` +
  `<tr><td align="left" style="padding:0;line-height:0;font-size:0;background:#ffffff"><img src="${IMG}/Signage_Email_Header.png" alt="Adinn Signage Solutions" width="700" style="display:block;width:100%;max-width:700px;height:auto;border:0"></td></tr>` +
  `<tr><td height="5" style="height:5px;font-size:0;line-height:0;background-color:#d71920;background-image:linear-gradient(90deg,#111111,#d71920)">&nbsp;</td></tr>` +
  `<tr><td style="padding:22px 24px 6px;font-family:${F}"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 16px"><tr>` +
  `<td valign="middle" style="border-left:3px solid ${ACCENT}"><div style="font-size:21px;line-height:1.3;font-weight:700;letter-spacing:-.2px;color:${NAVY};padding-left:14px">${esc(title)}</div>` +
  (sub ? `<div style="font-size:13px;font-weight:400;line-height:1.6;color:${MUTED};padding:3px 0 0 14px">${esc(sub)}</div>` : '') + '</td>' +
  (requestId ? `<td align="right" valign="top" style="padding:2px 0 0 12px;font-family:${F}"><div style="font-size:10.5px;font-weight:700;letter-spacing:.3px;text-transform:uppercase;color:${NAVY}">Request ID</div><div style="font-size:12px;font-weight:400;color:${INK};margin-top:2px;word-break:break-all">${esc(requestId)}</div></td>` : '') + '</tr></table>';
const chips = (d, type) =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="6" style="margin:0 -6px 10px;width:calc(100% + 12px)"><tr>` +
  [['Request ID', d.requestId], ['Request Date', d.date], ['Request Type', type], ['Requested By', d.source]]
    .map(([l, v]) => `<td width="25%" valign="top" style="background:#f7f7f7;border:1px solid #e5e5e5;border-radius:8px;padding:10px"><div style="font-size:11px;font-weight:700;color:${NAVY}">${esc(l)}</div><div style="font-size:11.5px;font-weight:400;color:${INK};margin-top:2px;word-break:break-word">${esc(v)}</div></td>`).join('') + '</tr></table>';
const para = (h) => `<p style="font-size:13px;font-weight:400;line-height:1.7;color:${INK};margin:0 0 12px">${h}</p>`;
const rowCell = ([l, v], span, pct, divider) => `<td colspan="${span}" width="${pct}%" valign="top" style="padding:10px;border-bottom:1px solid #ececec;${divider ? 'border-left:1px solid #ececec;' : ''}"><div style="font-size:12px;font-weight:700;color:${NAVY}">${esc(l)}</div><div style="font-size:11.5px;font-weight:400;color:${INK};line-height:1.5;margin-top:2px;word-break:break-word">${esc(v)}</div></td>`;
const rows = (r, cols = 3) => {
  const items = r.filter(([, v]) => String(v ?? '').trim()).map(([l, v]) => [l, String(v)]);
  const pct = Math.floor(100 / cols); let o = '<table role="presentation" width="100%" cellpadding="0" cellspacing="0">'; let buf = [];
  const flush = () => { if (!buf.length) return; o += '<tr>' + buf.map((it, i) => rowCell(it, 1, pct, i > 0)).join(''); for (let i = buf.length; i < cols; i++) o += `<td width="${pct}%" style="border-bottom:1px solid #ececec;border-left:1px solid #ececec">&nbsp;</td>`; o += '</tr>'; buf = []; };
  for (const it of items) { if (it[1].length > 34) { flush(); o += '<tr>' + rowCell(it, cols, 100, false) + '</tr>'; } else { buf.push(it); if (buf.length === cols) flush(); } }
  flush(); return o + '</table>';
};
const card = (t, body, bg = '#f5f5f5') => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #dddddd;border-radius:9px;overflow:hidden;margin:0 0 14px"><tr><td style="padding:11px 14px;background:${bg}"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td valign="middle" style="color:${ACCENT};font-size:13px;font-weight:700;letter-spacing:.2px">${esc(t)}</td></tr></table></td></tr><tr><td style="padding:2px 6px 6px;background:#ffffff">${body}</td></tr></table>`;
const BADGE = { pdf: ['PDF', '#d71920'], xls: ['XLS', '#111111'], xlsx: ['XLS', '#111111'], png: ['IMG', '#111111'], jpg: ['IMG', '#111111'] };
const files = (t, list, hint = '') => card(t, `<div style="padding:8px 8px 2px">${hint ? `<div style="font-size:11px;color:${MUTED};margin:0 0 8px">${esc(hint)}</div>` : ''}${list.map(([n, m]) => { const [tag, col] = BADGE[n.split('.').pop()] || ['FILE', '#111111']; return `<div style="display:inline-block;vertical-align:top;width:47%;min-width:200px;margin:0 1.5% 8px 0;border:1px solid #e5e5e5;border-radius:8px;padding:8px 10px;box-sizing:border-box"><span style="display:inline-block;background:${col};color:#fff;font-size:9px;font-weight:600;border-radius:3px;padding:2px 5px;margin-right:6px">${tag}</span><span style="font-size:11px;font-weight:500;color:${NAVY}">${esc(n)}</span><div style="font-size:10px;color:${MUTED};margin-top:3px">${esc(m)}</div></div>`; }).join('')}</div>`, '#fdecee');
const noteBar = (t) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 12px;background:#f7f7f7;border:1px solid #dddddd;border-left:3px solid #d71920;border-radius:6px"><tr><td valign="middle" style="padding:11px 14px;font-size:12px;line-height:1.6;color:#111111"><div style="font-size:13px;font-weight:700;margin:0 0 2px">Please note</div>${esc(t)}</td></tr></table>`;
const choices = (t) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 10px;background:#f7f7f7;border:1px solid #dddddd;border-radius:9px"><tr><td style="padding:14px 16px"><div style="font-size:12.5px;font-weight:500;color:${NAVY};margin:0 0 10px">${esc(t)}</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td width="49%" align="center" style="background:#ffffff;border:1px solid #111111;border-radius:8px;padding:11px;font-size:14px;font-weight:600;color:#111111">APPROVED</td><td width="2%">&nbsp;</td><td width="49%" align="center" style="background:#d71920;border:1px solid #d71920;border-radius:8px;padding:11px;font-size:14px;font-weight:600;color:#ffffff">NOT APPROVED</td></tr></table></td></tr></table>`;
const end = (g, team) =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:6px;border-top:1px solid #dddddd"><tr><td valign="bottom" style="font-size:12px;line-height:1.7;color:#444444;padding:14px 0 14px">${esc(g)}<br><strong style="font-weight:600;color:${NAVY}">${esc(team)}</strong><br>Adinn Advertising Services Ltd.</td>` +
  `<td align="right" valign="bottom" style="padding:6px 0 14px"><img src="${LOGO}" alt="Adinn" height="38" style="height:38px;width:auto;border:0;display:inline-block"><div style="font-size:12px;color:${ACCENT};font-style:italic;font-weight:500;margin-top:4px">Ideas into Visible Impact</div></td></tr></table></td></tr>` +
  `<tr><td style="padding:10px 24px;background:#f7f7f7;border-top:1px solid #dddddd;font-family:${F};font-size:11px;color:${MUTED};text-align:center"><strong style="color:#111111">SYSTEM GENERATED EMAIL</strong> &nbsp;|&nbsp; ADINN CRM &nbsp;|&nbsp; Operations Workflow</td></tr>` +
  `<tr><td style="padding:0;line-height:0;font-size:0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td width="70%" height="6" style="background:${NAVY};height:6px;font-size:0;line-height:0">&nbsp;</td><td width="30%" height="6" style="background:${ACCENT};height:6px;font-size:0;line-height:0">&nbsp;</td></tr></table></td></tr></table></td></tr></table></body></html>`;

const th = (t, a = 'right') => `<td align="${a}" style="padding:9px 8px;font-size:11px;font-weight:700;letter-spacing:.3px;text-transform:uppercase;color:${MUTED};background:#f5f5f5;border-bottom:1px solid #d1d5db">${esc(t)}</td>`;
const td = (t, a = 'left', x = '') => `<td align="${a}" valign="top" style="padding:9px 8px;border-bottom:1px solid #f0f1f3;font-size:12.5px;color:${INK};${x}">${esc(t)}</td>`;
const infoBox = (bg, bd, col, head, text) => closing(head);
const statusLabel = (t) => `<div style="margin:0 0 12px"><span style="display:inline-block;background:#e8f5ec;border:1px solid #bfe3c9;color:#166534;font-size:12px;font-weight:700;border-radius:14px;padding:5px 12px">${esc(t)}</span></div>`;

const project = { client: 'Dalmia Cement (Bharat) Ltd', code: 'ADN-PRJ-20261', orderNo: '20261112ORD#3', period: '14 Dec 2026 - 18 Dec 2026', shops: '24', name: 'Dalmia Dealer Boards - Ariyalur' };
const projectCard = (extra = []) => card('Project Details', rows([['Client', project.client], ['Project Code', project.code], ['Order No.', project.orderNo], ['Recce Period', project.period], ['Total Shops', project.shops], ['Project', project.name], ...extra]));
const employee = { name: 'Ravi Kumar', id: 'ADN-1042' };
const account = [['Bank', 'State Bank of India'], ['Account Holder', 'Ravi Kumar'], ['Account Number', '123456789012'], ['IFSC Code', 'SBIN0001234'], ['Mobile Number', '9876543210']];
const meta = (id, source = 'Operations Team') => ({ requestId: id, date: '17 Dec 2026', source });

// ---------- 1. First mail: CMD approved 10,000, release 5,000 now, rest on hold ----------
const allowanceMail = (file, partial) => {
  const approved = 10000, now = 5000, hold = approved - now;
  const lines = [['1', 'Chennai', 'Ariyalur', 'Travel (bus)', '1', '₹1,500', '₹1,500.00'], ['2', 'Ariyalur', 'Ariyalur', 'Labour', '4', '₹1,500', '₹6,000.00'], ['3', 'Ariyalur', 'Ariyalur', 'Food & Accommodation', '4', '₹625', '₹2,500.00']];
  const t3 = (l, v, bg, bd, col) => `<td width="33%" valign="top" style="background:${bg};border:1px solid ${bd};border-radius:8px;padding:11px 12px"><div style="font-size:10.5px;font-weight:700;letter-spacing:.3px;text-transform:uppercase;color:${MUTED}">${esc(l)}</div><div style="font-size:18px;font-weight:700;margin-top:3px;color:${col}">${esc(v)}</div></td>`;
  const personBody =
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 4px"><tr><td valign="middle" style="padding:8px 8px 4px"><div style="font-size:15px;font-weight:700;color:${NAVY}">${esc(employee.name)}</div><div style="font-size:11.5px;color:${MUTED}">Employee ID: ${employee.id}</div></td><td align="right" valign="middle" style="padding:8px 8px 4px"><span style="display:inline-block;background:#fdf2f2;border:1px solid #f3c9cc;border-radius:8px;padding:6px 12px"><span style="display:block;font-size:10.5px;color:${MUTED}">Approved Amount</span><span style="font-size:16px;font-weight:700;color:${ACCENT}">${esc(inr(approved))}</span></span></td></tr></table>` +
    rows(account) +
    `<div style="padding:12px 8px 2px;font-size:12px;font-weight:700;color:${NAVY}">Allowance Details</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${th('Sr.No', 'left')}${th('From', 'left')}${th('To', 'left')}${th('Description', 'left')}${th('Days')}${th('Per Day')}${th('Amount')}</tr>` +
    lines.map((r) => `<tr>${r.map((c, i) => td(c, i < 4 ? 'left' : 'right', i === 6 ? 'font-weight:600' : '')).join('')}</tr>`).join('') +
    `<tr><td colspan="6" align="right" style="padding:10px 8px;font-size:12.5px;font-weight:700;background:#fdf2f2">Total ${esc(employee.name)}</td><td align="right" style="padding:10px 8px;font-size:13px;font-weight:700;color:${ACCENT};background:#fdf2f2">${esc(inr(approved))}</td></tr></table>`;
  writeFileSync(join(out, file),
    start('Recce Allowance - Payment Approved', '', 'Adn-Signage-Allowance-17122601') +
    hello() + projectCard() +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 14px;background:#fdf2f2;border:1px solid #f3c9cc;border-radius:9px"><tr><td style="padding:16px 18px"><div style="font-size:12px;font-weight:700;color:${NAVY}">${partial ? 'Total Amount Approved by CMD' : 'Total Amount Payable'}</div><div style="font-size:28px;font-weight:700;line-height:1.3;color:${ACCENT}">${esc(inr(approved))}</div><div style="font-size:12px;color:${MUTED}">1 employee &nbsp;|&nbsp; ${project.shops} shops</div></td></tr></table>` +
    (partial ? card('Release Plan', `<table role="presentation" width="100%" cellpadding="0" cellspacing="6" style="margin:4px -6px 0;width:calc(100% + 12px)"><tr>${t3('Approved by CMD', inr(approved), '#f7f7f7', '#e5e5e5', NAVY)}${t3('Release Now', inr(now), '#e8f5ec', '#bfe3c9', '#166534')}${t3('On Hold', inr(hold), '#fff7e6', '#f5d9a3', '#b45309')}</tr></table>`) : '') +
    card(`${employee.name} - Bank & Allowance Details`, personBody) +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 14px;background:#f2f2f2;border:1px solid #dddddd;border-radius:9px"><tr><td style="padding:13px 16px"><div style="font-size:15px;font-weight:700;color:${NAVY}">Grand Total</div><div style="font-size:12px;color:${MUTED}">Payment for 1 employee</div></td><td align="right" style="padding:13px 16px;font-size:22px;font-weight:700;color:${ACCENT}">${esc(inr(approved))}</td></tr></table>` +
    (partial ? infoBox('#e8f5ec', '#bfe3c9', '#14532d', `Release ${esc(inr(now))} now under Suspense Account. ${esc(inr(hold))} is on hold.`, 'Please process the payment and retain the Request ID in the payment confirmation reply.') : infoBox('#e8f5ec', '#bfe3c9', '#14532d', 'Approved for payment under Suspense Account.', 'Please process the payment and retain the Request ID in the payment confirmation reply.')) +
    end('Regards,', 'Recce Operations Team'));
};
allowanceMail('inhouse-allowance-part-release.html', true);
allowanceMail('inhouse-allowance.html', false);

// ---------- 2-5. Balance / extra / excess (mirror of signage_inhouse_balance_request.php) ----------
const balanceMail = (file, s) => {
  const { kind, approved, released, bills, reason } = s;
  const billsTotal = bills.reduce((a, b) => a + b[3], 0);
  const within = Math.min(billsTotal, approved), extra = Math.max(0, billsTotal - approved), heldLeft = Math.max(0, approved - released);
  const balanceDue = Math.max(0, within - released), closed = Math.max(0, approved - Math.max(billsTotal, released)), recover = Math.max(0, released - billsTotal);
  const cfg = kind === 'extra'
    ? { title: 'Inhouse Allowance - Extra Amount Approval', sub: 'The verified bills are above the amount approved by CMD. Please approve the extra amount.', type: 'Extra Amount', label: 'Extra Amount Requested', head: extra, bg: '#fff7e6', bd: '#f5d9a3' }
    : kind === 'recover'
      ? { title: 'Inhouse Allowance - Excess Amount Return', sub: 'The verified bills are lower than the amount already released. The excess has to be returned.', type: 'Excess Return', label: 'Amount to Return', head: recover, bg: '#fdf2f2', bd: '#f3c9cc' }
      : { title: 'Inhouse Allowance - Balance Release Request', sub: 'The bills are verified. Please release the balance that was kept on hold.', type: 'Balance Release', label: 'Balance to Release', head: balanceDue, bg: '#e8f5ec', bd: '#bfe3c9' };
  const who = ` (${employee.name})`;
  const tile = (l, v, bg = '#f7f7f7', bd = '#e5e5e5', col = NAVY) => `<td width="25%" valign="top" style="background:${bg};border:1px solid ${bd};border-radius:8px;padding:11px 12px"><div style="font-size:10.5px;font-weight:700;letter-spacing:.3px;text-transform:uppercase;color:${MUTED}">${esc(l)}</div><div style="font-size:17px;font-weight:700;margin-top:3px;color:${col}">${esc(v)}</div></td>`;
  const line = (l, v, total = false, note = '') => `<tr><td style="padding:9px 10px;border-bottom:1px solid #ececec;font-size:12.5px;color:${INK};${total ? 'background:#f2f2f2;font-weight:700;' : ''}">${esc(l)}${note ? `<div style="font-size:11px;font-weight:400;color:${MUTED}">${esc(note)}</div>` : ''}</td><td align="right" valign="top" style="padding:9px 10px;border-bottom:1px solid #ececec;font-size:12.5px;color:${total ? ACCENT : INK};${total ? 'background:#f2f2f2;font-weight:700;' : ''}">${esc(v)}</td></tr>`;
  let sum = '<table role="presentation" width="100%" cellpadding="0" cellspacing="0">';
  if (kind === 'extra') sum += line('Approved by CMD', inr(approved)) + line('Bills verified', inr(billsTotal)) + line('Balance on hold (already approved)', inr(heldLeft), false, `Approved earlier, kept on hold after the first release of ${inr(released)}`) + line('Extra over the approved amount', inr(extra), false, 'Needs CMD approval') + line('Total to release after approval', inr(heldLeft + extra), true);
  else if (kind === 'recover') sum += line('Released earlier', inr(released)) + line('Bills verified', inr(billsTotal)) + line('Amount to be returned', inr(recover), true, 'Released amount minus the amount spent') + (closed > 0 ? line('Approved but not needed', inr(closed), false, 'Closed, no payment') : '');
  else sum += line('Approved by CMD', inr(approved)) + line('Bills verified', inr(billsTotal)) + line('Eligible amount', inr(within), false, 'Lower of the approved amount and the verified bills') + line('Less: released earlier', inr(-released)) + line('Balance to release now', inr(balanceDue), true) + (closed > 0 ? line('Approved but not needed', inr(closed), false, 'Closed, no payment') : '');
  sum += '</table>';

  const relTable = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${th('Sr.No', 'left')}${th('Date', 'left')}${th('Reference', 'left')}${th('Note', 'left')}${th('Amount')}</tr><tr>${td('1')}${td('14 Dec 2026')}${td('Adn-Signage-Allowance-17122601')}${td('First part release')}${td(inr(released), 'right', 'font-weight:600')}</tr><tr><td colspan="4" align="right" style="padding:10px 8px;font-size:12.5px;font-weight:700;background:#f2f2f2">Total released</td><td align="right" style="padding:10px 8px;font-size:13px;font-weight:700;color:${ACCENT};background:#f2f2f2">${esc(inr(released))}</td></tr></table>`;
  const billTable = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${th('Sr.No', 'left')}${th('Date', 'left')}${th('Description', 'left')}${th('Status', 'left')}${th('Amount')}</tr>` + bills.map((b, i) => `<tr>${td(String(i + 1))}${td(b[0])}${td(b[1])}${td(b[2])}${td(inr(b[3]), 'right', 'font-weight:600')}</tr>`).join('') + `<tr><td colspan="4" align="right" style="padding:10px 8px;font-size:12.5px;font-weight:700;background:#f2f2f2">Total verified bills</td><td align="right" style="padding:10px 8px;font-size:13px;font-weight:700;color:${ACCENT};background:#f2f2f2">${esc(inr(billsTotal))}</td></tr></table>`;

  const ask = kind === 'extra'
    ? choices('Please reply to this email with exactly one of the following:') + noteBar(`APPROVED releases the extra ${inr(extra)} together with the balance on hold. NOT APPROVED releases only the approved balance. Please keep the Request ID in the subject.`)
    : kind === 'recover'
      ? infoBox('#fdf2f2', '#f3c9cc', '#7f1d1d', `${esc(employee.name)} has to return ${esc(inr(recover))}`, `Released ${esc(inr(released))}, spent ${esc(inr(billsTotal))}. Please check that the amount is received and reply to this email with the confirmation, keeping the Request ID.`)
      : infoBox('#e8f5ec', '#bfe3c9', '#14532d', `Approved by CMD. Balance of ${esc(inr(balanceDue))} to be released under Suspense Account.`, 'Please process the payment and keep the Request ID in the payment confirmation reply.');

  writeFileSync(join(out, file),
    start(cfg.title, '', s.id) +
    hello() + projectCard([['Employee', employee.name], ['Employee ID', employee.id]]) +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="6" style="margin:0 -6px 8px;width:calc(100% + 12px)"><tr>${tile('Approved by CMD', inr(approved))}${tile('Released so far', inr(released))}${tile('Bills Verified', inr(billsTotal))}${tile(cfg.label, inr(cfg.head), cfg.bg, cfg.bd, ACCENT)}</tr></table>` +
    card('Amount Details', sum) +
    (kind === 'extra' && reason ? card('Reason for Extra Amount', `<div style="font-size:13px;line-height:1.7;color:${INK};padding:8px 8px 4px">${esc(reason)}</div>`) : '') +
    card('Payments Already Released', relTable) + card('Verified Bills', billTable) +
    (kind !== 'recover' ? card('Bank Details', rows(account)) : '') +
    files('Attachments', [['Verified-bills-Ariyalur.pdf', '412 KB'], ['Bill-verification-sheet.xlsx', '36 KB']], 'Bills and the verification sheet') +
    ask + end('Regards,', 'Recce Operations Team'));
};

// 2. Bills match the approval: release the whole held balance
balanceMail('inhouse-balance-release.html', {
  kind: 'balance', id: 'Adn-Signage-AllowBal-20122601', approved: 10000, released: 5000,
  bills: [['14 Dec 2026', 'Bus ticket Chennai - Ariyalur', 'Verified', 1500], ['15 Dec 2026', 'Labour payment (4 days)', 'Verified', 6000], ['18 Dec 2026', 'Food & accommodation', 'Verified', 2500]],
});
// 3. Bills lower than approved: release only what the bills need, close the rest
balanceMail('inhouse-balance-partial.html', {
  kind: 'balance', id: 'Adn-Signage-AllowBal-20122602', approved: 10000, released: 5000,
  bills: [['14 Dec 2026', 'Bus ticket Chennai - Ariyalur', 'Verified', 1500], ['15 Dec 2026', 'Labour payment (3 days)', 'Verified', 4500], ['18 Dec 2026', 'Food & accommodation', 'Verified', 2000]],
});
// 4. Bills above the approval: CMD approves the extra amount
balanceMail('inhouse-extra-amount.html', {
  kind: 'extra', id: 'Adn-Signage-AllowExtra-20122601', approved: 10000, released: 5000,
  reason: 'The recce ran one extra day because two shops were closed on the first visit. Labour, food and stay for that day are included in the bills.',
  bills: [['14 Dec 2026', 'Bus ticket Chennai - Ariyalur', 'Verified', 1500], ['15 Dec 2026', 'Labour payment (5 days)', 'Verified', 7500], ['18 Dec 2026', 'Food & accommodation (5 days)', 'Verified', 2200]],
});
// 5. Bills lower than what is already released: adjust the excess
balanceMail('inhouse-excess-adjustment.html', {
  kind: 'recover', id: 'Adn-Signage-AllowAdj-20122601', approved: 10000, released: 5000,
  bills: [['14 Dec 2026', 'Bus ticket Chennai - Ariyalur', 'Verified', 1500], ['15 Dec 2026', 'Labour payment (1 day)', 'Verified', 1500], ['15 Dec 2026', 'Food & accommodation', 'Verified', 1000]],
});

// ---------- Vendor payment (mirror of signage_vendor_payment_request.php) ----------
const vendor = [['Vendor', 'Sri Murugan Signs'], ['Vendor ID', '13200'], ['Mobile', '8980898988'], ['Email', 'sathish@gmail.com'], ['PAN', 'ABCDE1234F'], ['GST', '33ABCDE1234F1Z5'], ['Invoice No.', 'SMS/2026/118'], ['Invoice Date', '19 Dec 2026'], ['Address', 'No.32, Pandiyan Street, Pikulam, Madurai, Tamil Nadu, 625010']];
const vendorAccount = [['Bank', 'Indian Bank'], ['Account Holder', 'Sri Murugan Signs'], ['Account Number', '987654321098'], ['IFSC Code', 'IDIB000M123'], ['Mobile Number', '8980898988']];
const vendorMail = (file, s) => {
  const { kind, approved, released, reason } = s;
  const work = s.work || [];
  const workTotal = work.reduce((a, w) => a + w.amount, 0);
  const within = Math.min(workTotal, approved), extra = Math.max(0, workTotal - approved), heldLeft = Math.max(0, approved - released);
  const balanceDue = Math.max(0, within - released), closed = Math.max(0, approved - Math.max(workTotal, released)), recover = Math.max(0, released - workTotal);
  const percent = s.workPercent || 0;
  const relNow = s.releaseNow ?? Math.max(0, approved * percent / 100 - released), relHold = Math.max(0, approved - released - relNow);
  const cfg = {
    advance: { title: 'Vendor Payment - Advance Release Request', sub: 'The vendor cost is approved. Please release only a part now; the rest stays on hold until the work is verified.', type: 'Advance Payment' },
    full: { title: 'Vendor Payment - Full Amount Release Request', sub: '', type: 'Full Payment', label: 'Amount to Release', head: heldLeft, bg: '#e8f5ec', bd: '#bfe3c9' },
    balance: { title: 'Vendor Payment - Balance Release Request', sub: 'The work is verified. Please release the balance that was kept on hold.', type: 'Balance Payment', label: 'Balance to Release', head: balanceDue, bg: '#e8f5ec', bd: '#bfe3c9' },
    extra: { title: 'Vendor Payment - Extra Amount Approval', sub: 'The verified work is above the approved vendor cost. Please approve the extra amount.', type: 'Extra Amount', label: 'Extra Amount Requested', head: extra, bg: '#fff7e6', bd: '#f5d9a3' },
    recover: { title: 'Vendor Payment - Excess Payment Adjustment', sub: 'The verified work is lower than the amount already paid. The excess has to be adjusted.', type: 'Excess Adjustment', label: 'Excess to be Adjusted', head: recover, bg: '#fdf2f2', bd: '#f3c9cc' },
  }[kind];
  const of = ' for Sri Murugan Signs';
  const tile = (l, v, w, bg = '#f7f7f7', bd = '#e5e5e5', col = NAVY) => `<td width="${w}%" valign="top" style="background:${bg};border:1px solid ${bd};border-radius:8px;padding:11px 12px"><div style="font-size:10.5px;font-weight:700;letter-spacing:.3px;text-transform:uppercase;color:${MUTED}">${esc(l)}</div><div style="font-size:17px;font-weight:700;margin-top:3px;color:${col}">${esc(v)}</div></td>`;
  const tiles = kind === 'advance'
    ? tile('Approved Amount', inr(approved), 33) + tile('Release Now', inr(relNow), 33, '#e8f5ec', '#bfe3c9', '#166534') + tile('On Hold', inr(relHold), 33, '#fff7e6', '#f5d9a3', '#b45309')
    : tile('Approved Amount', inr(approved), 25) + tile('Paid so far', inr(released), 25) + tile('Work Verified', inr(workTotal), 25) + tile(cfg.label, inr(cfg.head), 25, cfg.bg, cfg.bd, ACCENT);
  const line = (l, v, total = false, note = '') => `<tr><td style="padding:9px 10px;border-bottom:1px solid #ececec;font-size:12.5px;color:${INK};${total ? 'background:#f2f2f2;font-weight:700;' : ''}">${esc(l)}${note ? `<div style="font-size:11px;font-weight:400;color:${MUTED}">${esc(note)}</div>` : ''}</td><td align="right" valign="top" style="padding:9px 10px;border-bottom:1px solid #ececec;font-size:12.5px;color:${total ? ACCENT : INK};${total ? 'background:#f2f2f2;font-weight:700;' : ''}">${esc(v)}</td></tr>`;
  let sum = '<table role="presentation" width="100%" cellpadding="0" cellspacing="0">';
  if (kind === 'full') sum += line('Approved vendor cost', inr(approved)) + line('Full amount to release', inr(heldLeft), true);
  else if (kind === 'advance') sum += line('Approved vendor cost', inr(approved)) + (percent ? line('Work completed', percent + '%') : '') + line('On hold', inr(relHold), false, 'Released after the work is verified') + line('Release now', inr(relNow), true);
  else if (kind === 'extra') sum += line('Approved vendor cost', inr(approved)) + line('Work verified', inr(workTotal)) + line('Balance on hold (already approved)', inr(heldLeft), false, `Approved earlier, kept on hold after the first payment of ${inr(released)}`) + line('Extra over the approved cost', inr(extra), false, 'Needs approval') + line('Total to pay after approval', inr(heldLeft + extra), true);
  else if (kind === 'recover') sum += line('Paid earlier', inr(released)) + line('Work verified', inr(workTotal)) + line('Amount to be returned', inr(recover), true, 'Paid amount minus the verified work') + (closed > 0 ? line('Approved but not needed', inr(closed), false, 'Closed, no payment') : '');
  else sum += line('Approved vendor cost', inr(approved)) + line('Work verified', inr(workTotal)) + line('Eligible amount', inr(within), false, 'Lower of the approved cost and the verified work') + line('Less: paid earlier', inr(-released)) + line('Balance to release now', inr(balanceDue), true) + (closed > 0 ? line('Approved but not needed', inr(closed), false, 'Closed, no payment') : '');
  sum += '</table>';

  const relTable = released > 0 ? card('Payments Already Made', `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${th('Sr.No', 'left')}${th('Date', 'left')}${th('Reference', 'left')}${th('Note', 'left')}${th('Amount')}</tr><tr>${td('1')}${td('14 Dec 2026')}${td('Adn-Signage-VenPay-17122601')}${td('Advance payment')}${td(inr(released), 'right', 'font-weight:600')}</tr><tr><td colspan="4" align="right" style="padding:10px 8px;font-size:12.5px;font-weight:700;background:#f2f2f2">Total paid</td><td align="right" style="padding:10px 8px;font-size:13px;font-weight:700;color:${ACCENT};background:#f2f2f2">${esc(inr(released))}</td></tr></table>`) : '';
  const workTable = work.length && kind !== 'advance' ? card('Verified Work', `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${th('Sr.No', 'left')}${th('Area / Work', 'left')}${th('Shops')}${th('Rate')}${th('Status', 'left')}${th('Amount')}</tr>` + work.map((w, i) => `<tr>${td(String(i + 1))}${td(w.area)}${td(String(w.shops), 'right')}${td(inr(w.rate), 'right')}${td('Verified')}${td(inr(w.amount), 'right', 'font-weight:600')}</tr>`).join('') + `<tr><td colspan="5" align="right" style="padding:10px 8px;font-size:12.5px;font-weight:700;background:#f2f2f2">Total verified work</td><td align="right" style="padding:10px 8px;font-size:13px;font-weight:700;color:${ACCENT};background:#f2f2f2">${esc(inr(workTotal))}</td></tr></table>`) : '';
  const ask = kind === 'extra'
    ? choices('Please reply to this email with exactly one of the following:') + noteBar(`APPROVED pays the extra ${inr(extra)} together with the balance on hold. NOT APPROVED pays only the approved balance. Please keep the Request ID in the subject.`)
    : kind === 'recover'
      ? infoBox('#fdf2f2', '#f3c9cc', '#7f1d1d', `Vendor has to return ${esc(inr(recover))}`, 'Please check that the amount is received (or adjust it in the next vendor payment) and reply with the confirmation, keeping the Request ID.')
      : kind === 'advance'
        ? infoBox('#e8f5ec', '#bfe3c9', '#14532d', `Release ${esc(inr(relNow))} now under Suspense Account. ${esc(inr(relHold))} is on hold.`, 'Please process the payment and keep the Request ID in the payment confirmation reply.')
        : kind === 'full'
          ? infoBox('#e8f5ec', '#bfe3c9', '#14532d', `Release the full amount of ${esc(inr(heldLeft))}.`, 'Please process the payment and keep the Request ID in the payment confirmation reply.')
          : infoBox('#e8f5ec', '#bfe3c9', '#14532d', `Balance of ${esc(inr(balanceDue))} to be released under Suspense Account.`, 'Please process the payment and keep the Request ID in the payment confirmation reply.');

  writeFileSync(join(out, file),
    start(cfg.title, '', s.id) +
    hello() + (kind === 'advance' && percent ? para(`${percent}% of the work has been completed.`) : '') +
    card('Project Details', rows([['Client', project.client], ['Project Code', project.code], ['Order No.', project.orderNo], ['Work Period', project.period], ['Total Shops', project.shops], ['Project', project.name]])) +
    card('Vendor Details', rows(vendor)) +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="6" style="margin:0 -6px 8px;width:calc(100% + 12px)"><tr>${tiles}</tr></table>` +
    card('Amount Details', sum) +
    (kind === 'extra' && reason ? card('Reason for Extra Amount', `<div style="font-size:13px;line-height:1.7;color:${INK};padding:8px 8px 4px">${esc(reason)}</div>`) : '') +
    relTable + workTable +
    (kind !== 'recover' ? card('Vendor Bank Details', rows(vendorAccount)) : '') +
    files('Attachments', [['Invoice-SMS-118.pdf', '286 KB'], ['Work-verification-sheet.xlsx', '41 KB']], 'Invoice and the work verification sheet') +
    ask + end('Regards,', 'Recce Operations Team'));
};
const w = (area, shops, rate) => ({ area, shops, rate, amount: shops * rate });
// V1. Approved 40,000, advance 20,000 now, rest on hold
vendorMail('vendor-payment-advance.html', { kind: 'advance', id: 'Adn-Signage-VenPay-14122601', approved: 40000, released: 0, releaseNow: 20000 });
// V2. Work matches the approval: release the whole balance
vendorMail('vendor-payment-balance.html', { kind: 'balance', id: 'Adn-Signage-VenPay-19122601', approved: 40000, released: 20000, work: [w('Ariyalur', 12, 1500), w('Perambalur', 10, 1500), w('Jayankondam', 4, 1750)] });
// V3. Work lower than approved: pay only what the work needs, close the rest
vendorMail('vendor-payment-balance-partial.html', { kind: 'balance', id: 'Adn-Signage-VenPay-19122602', approved: 40000, released: 20000, work: [w('Ariyalur', 12, 1500), w('Perambalur', 8, 1500)] });
// V4. Work above the approval: extra amount for approval
vendorMail('vendor-payment-extra.html', { kind: 'extra', id: 'Adn-Signage-VenPay-19122603', approved: 40000, released: 20000, reason: 'Four more shops were added by the client after the order was approved, and the vendor completed them in the same trip.', work: [w('Ariyalur', 14, 1500), w('Perambalur', 12, 1500), w('Jayankondam', 6, 1500)] });
// V5. Work lower than what is already paid: adjust the excess
vendorMail('vendor-payment-excess-adjustment.html', { kind: 'recover', id: 'Adn-Signage-VenPay-19122604', approved: 40000, released: 20000, work: [w('Ariyalur', 8, 1500), w('Perambalur', 4, 1500)] });

// Vendor: advance after 85% of the work, and the full amount at once
vendorMail('vendor-payment-advance-85.html', { kind: 'advance', id: 'Adn-Signage-VenPay-24122601', approved: 10000, released: 0, workPercent: 85 });
vendorMail('vendor-payment-full.html', { kind: 'full', id: 'Adn-Signage-VenPay-24122602', approved: 10000, released: 0, work: [w('Ariyalur', 10, 1000)] });

// ---------- Two in-house persons on one project: each one separately + overall ----------
const grid = (head, body, total) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${head.map((h, i) => th(h, i ? 'right' : 'left')).join('')}</tr>${body.concat(total ? [total] : []).map((r) => `<tr>${r.map((c, i) => td(c, i ? 'right' : 'left', r === total ? 'font-weight:700' : '')).join('')}</tr>`).join('')}</table>`;
const sumBy = (l, k) => l.reduce((n, x) => n + x[k], 0);
const two = [{ name: 'Ravi Kumar', approved: 1000, released: 1000, bills: 500 }, { name: 'Suresh M', approved: 2000, released: 1000, bills: 2000 }]
  .map((p) => ({ ...p, give: Math.max(0, Math.min(p.bills, p.approved) - p.released), back: Math.max(0, p.released - p.bills) }));
writeFileSync(join(out, 'inhouse-two-persons-return.html'),
  start('Inhouse Allowance - Excess Amount Return', '', 'Adn-Signage-AllowAdj-24122601') + hello() + projectCard() +
  two.map((p, i) => card(`${i + 1}. ${p.name}`, grid(['Released', 'Spent (Bills)', 'To Release', 'To Return'], [[inr(p.released), inr(p.bills), inr(p.give), inr(p.back)]]) + (p.back ? `<div style="padding:9px 8px;font-size:12.5px;color:#7f1d1d"><strong>${esc(p.name)} has to return ${inr(p.back)}.</strong></div>` : ''))).join('') +
  card('Overall Amount Summary', grid(['Person', 'Approved', 'Released', 'Spent', 'To Release', 'To Return'], two.map((p) => [p.name, ...['approved', 'released', 'bills', 'give', 'back'].map((k) => inr(p[k]))]), ['Overall Total', ...['approved', 'released', 'bills', 'give', 'back'].map((k) => inr(sumBy(two, k)))])) +
  noteBar(`Total to release: ${inr(sumBy(two, 'give'))}. Total to be returned: ${inr(sumBy(two, 'back'))}. Please check and confirm by replying to this email, keeping the Request ID in the subject.`) +
  end('Regards,', 'Recce Operations Team'));
const part = [{ name: 'Ravi Kumar', approved: 10000, now: 5000 }, { name: 'Suresh M', approved: 6000, now: 3000 }].map((p) => ({ ...p, hold: p.approved - p.now }));
writeFileSync(join(out, 'inhouse-two-persons-part-release.html'),
  start('Recce Allowance - Payment Approved', '', 'Adn-Signage-Allowance-24122601') + hello() + projectCard() +
  card('Person-wise Summary', grid(['Person', 'Approved', 'Release Now', 'On Hold'], part.map((p) => [p.name, inr(p.approved), inr(p.now), inr(p.hold)]), ['Overall Total', inr(sumBy(part, 'approved')), inr(sumBy(part, 'now')), inr(sumBy(part, 'hold'))])) +
  infoBox('#e8f5ec', '#bfe3c9', '#14532d', `Release ${inr(sumBy(part, 'now'))} now under Suspense Account. ${inr(sumBy(part, 'hold'))} is on hold.`, 'Please process the payment and retain the Request ID in the payment confirmation reply.') +
  end('Regards,', 'Recce Operations Team'));

console.log('Wrote the inhouse and vendor payment preview .html files in', out);

// Vendor advance / full payment: the short approval mail with one table (mirror of the advance/full branch of the PHP template)
const approvalMail = (file, what, column, amount, balance, status) => {
  const cell = (v, x = '') => `<td style="border:1px solid #000;padding:9px 10px;font-size:13px;text-align:center${x}">${esc(v)}</td>`;
  const head = ['S.No', 'Project No', 'Vendor', 'Client', 'PO No', 'Bill Value', column, 'Balance Amount', 'Work', 'Work Status'].map((h) => `<th style="border:1px solid #000;background:#ccccff;padding:9px 10px;font-size:13px">${esc(h)}</th>`).join('');
  writeFileSync(join(out, file), `<!doctype html><html lang="en"><head><meta charset="UTF-8"><title>${what} (preview)</title></head><body style="margin:0;padding:16px;font-family:Arial,Helvetica,sans-serif;color:#222"><p style="font-size:14px">Dear Sir,</p><p style="font-size:14px">Please approve to provide <strong>Rs.${amount}/-</strong> ${what} against the PO for the mentioned work.</p><table cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:14px 0"><tr>${head}</tr><tr>${cell('1')}${cell('22070277')}${cell('Gk Digital')}${cell('Amul - Dindigul')}${cell('51165')}${cell('10,500.00')}${cell(amount, ';color:#e00000;font-weight:700')}${cell(balance)}${cell('Signage Recce Work')}${cell(status)}</tr></table><p style="font-size:14px">Kindly approve.</p><p style="font-size:13px;line-height:1.8;margin-top:28px">Thanks &amp; Regards,<br>Kathirmani S<br>6383616704</p></body></html>`);
};
approvalMail('vendor-payment-advance.html', 'Vendor Advance', '1st Advance Required Amount*', '4,550', '5,950.00', '85% Complete');
approvalMail('vendor-payment-advance-85.html', 'Vendor Advance', '1st Advance Required Amount*', '4,550', '5,950.00', '85% Complete');
approvalMail('vendor-payment-full.html', 'Vendor Full Payment', 'Full Payment Required Amount*', '10,500', '0.00', '100% Complete');
