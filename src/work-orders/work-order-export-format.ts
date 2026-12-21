import PDFDocument from 'pdfkit';
import { buffer } from 'node:stream/consumers';
import type { WorkOrder } from '../database/work-order-schema';
import { scheduleTimeZone } from '../scheduling/schedule-calendar';
import type { WorkOrderDetails, WorkOrderHistoryEntry } from './work-order-detail';

export const exportLanguages = ['en', 'sq'] as const;
export type ExportLanguage = (typeof exportLanguages)[number];

const labels = {
  en: {
    ticket: 'Work order',
    status: 'Status',
    category: 'Category',
    priority: 'Priority',
    path: 'Location path',
    created: 'Reported',
    due: 'Due',
    eta: 'ETA',
    latestEta: 'Last ETA',
    minutes: 'min',
    description: 'Description',
    summary: 'Work summary',
    parts: 'Parts',
    timeline: 'Timeline',
    reason: 'Reason',
    empty: 'None recorded',
    acknowledged: 'Acknowledged',
    categories: {
      electrical: 'Electrical',
      plumbing: 'Plumbing',
      hvac: 'Heating and cooling',
      elevator: 'Elevator',
    },
    priorities: { low: 'Low', normal: 'Normal', high: 'High', urgent: 'Urgent' },
    statuses: {
      reported: 'Reported',
      assigned: 'Assigned',
      en_route: 'On the way',
      in_progress: 'In progress',
      waiting_parts: 'Waiting for parts',
      done: 'Done',
      confirmed: 'Confirmed',
      reopened: 'Reopened',
      cancelled: 'Cancelled',
    },
  },
  sq: {
    ticket: 'Urdhër pune',
    status: 'Statusi',
    category: 'Kategoria',
    priority: 'Prioriteti',
    path: 'Shtegu i vendndodhjes',
    created: 'Raportuar',
    due: 'Afati',
    eta: 'Mbërritja e parashikuar',
    latestEta: 'Mbërritja e fundit e parashikuar',
    minutes: 'min',
    description: 'Përshkrimi',
    summary: 'Përmbledhja e punës',
    parts: 'Pjesët',
    timeline: 'Historiku',
    reason: 'Arsyeja',
    empty: 'Nuk ka të dhëna',
    acknowledged: 'Pranuar',
    categories: {
      electrical: 'Elektrike',
      plumbing: 'Hidraulikë',
      hvac: 'Ngrohje dhe ftohje',
      elevator: 'Ashensor',
    },
    priorities: { low: 'I ulët', normal: 'Normal', high: 'I lartë', urgent: 'Urgjent' },
    statuses: {
      reported: 'Raportuar',
      assigned: 'Caktuar',
      en_route: 'Rrugës',
      in_progress: 'Në punë',
      waiting_parts: 'Në pritje të pjesëve',
      done: 'Përfunduar',
      confirmed: 'Konfirmuar',
      reopened: 'Rihapur',
      cancelled: 'Anuluar',
    },
  },
};

function eta({ etaMinMinutes, etaMaxMinutes }: WorkOrderHistoryEntry) {
  return etaMinMinutes !== null && etaMaxMinutes !== null
    ? `${etaMinMinutes}-${etaMaxMinutes}`
    : '';
}

function exportDetails(order: WorkOrder, details?: WorkOrderDetails) {
  const history = details?.history ?? [];
  const latestEta = history.findLast((entry) => Boolean(eta(entry)));
  return {
    path: order.locationPath.map(({ name }) => name).join(' / '),
    history,
    eta: latestEta ? eta(latestEta) : '',
    summary: history.findLast(({ workSummary }) => Boolean(workSummary))?.workSummary ?? '',
    returns: history
      .filter(({ action }) => action === 'reopened')
      .flatMap(({ reason }) => (reason ? [reason] : [])),
    parts: (details?.parts ?? []).map(
      ({ name, quantity, unitPrice }) => `${quantity} x ${name} (${unitPrice.toFixed(2)} EUR)`,
    ),
  };
}

export async function ticketPdf(
  order: WorkOrder,
  details: WorkOrderDetails | undefined,
  language: ExportLanguage,
) {
  const text = labels[language];
  const categories = new Map(Object.entries(text.categories));
  const data = exportDetails(order, details);
  const date = new Intl.DateTimeFormat(language, {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: scheduleTimeZone,
  });
  const document = new PDFDocument({
    size: 'A4',
    margins: { top: 54, bottom: 56, left: 56, right: 56 },
    info: { Title: `${text.ticket} ${order.number}` },
  });
  const content = buffer(document);
  const heading = (title: string) => {
    document.font('Helvetica-Bold').fontSize(13);
    if (document.y + 44 > document.page.height - document.page.margins.bottom) document.addPage();
    document.moveDown(0.9).fillColor('#384238').text(title).moveDown(0.35);
    document.font('Helvetica').fontSize(10).fillColor('#222222');
  };
  const line = (label: string, value: string) =>
    document.text(`${label}: ${value || text.empty}`, { lineGap: 3 });

  document.fillColor('#384238').font('Helvetica-Bold').fontSize(13).text(text.ticket);
  document.fontSize(27).text(order.number).moveDown(0.35);
  document.fontSize(16).text(order.title, { lineGap: 3 }).moveDown(0.7);
  document.font('Helvetica').fontSize(10).fillColor('#222222');
  line(text.status, text.statuses[order.status]);
  line(text.priority, text.priorities[order.priority]);
  line(text.category, categories.get(order.category) ?? order.category);
  line(text.path, data.path);
  line(text.created, date.format(order.createdAt));
  line(text.due, date.format(order.dueAt));
  if (data.eta) line(text.latestEta, `${data.eta} ${text.minutes}`);
  heading(text.description);
  document.text(order.description, { lineGap: 3 });
  heading(text.summary);
  document.text(data.summary || text.empty, { lineGap: 3 });
  heading(text.parts);
  for (const part of data.parts.length ? data.parts : [text.empty])
    document.text(part, { lineGap: 3 });
  heading(text.timeline);
  if (!data.history.length) document.text(text.empty);
  for (const entry of data.history) {
    if (document.y + 36 > document.page.height - document.page.margins.bottom) document.addPage();
    const status =
      entry.action === 'acknowledged' ? text.acknowledged : text.statuses[entry.toStatus];
    document.font('Helvetica-Bold').text(`${date.format(new Date(entry.occurredAt))} - ${status}`);
    document.font('Helvetica');
    if (eta(entry)) line(text.eta, `${eta(entry)} ${text.minutes}`);
    if (entry.reason) line(text.reason, entry.reason);
    document.moveDown(0.6);
  }

  document.end();
  return content;
}

function csvField(value: string) {
  const safe = /^[\t\r\n]|^\s*[=+\-@＝＋－＠]/u.test(value) ? "'" + value : value;
  return '"' + safe.replaceAll('"', '""') + '"';
}

function csvLine(fields: string[]) {
  return fields.map(csvField).join(',') + '\r\n';
}

export const csvHeader =
  '\uFEFF' +
  csvLine([
    'number',
    'title',
    'clientId',
    'locationPath',
    'category',
    'priority',
    'status',
    'source',
    'reporterId',
    'assigneeId',
    'createdAt',
    'dueAt',
    'etaMinutes',
    'workSummary',
    'parts',
    'timeline',
    'returnReasons',
  ]);

export function csvOrder(order: WorkOrder, details?: WorkOrderDetails) {
  const data = exportDetails(order, details);
  return csvLine([
    order.number,
    order.title,
    order.clientId,
    data.path,
    order.category,
    order.priority,
    order.status,
    order.source,
    order.reporterId,
    order.assigneeId ?? '',
    order.createdAt.toISOString(),
    order.dueAt.toISOString(),
    data.eta,
    data.summary,
    data.parts.join('\n'),
    data.history.map((entry) => `${entry.occurredAt} ${entry.action} ${entry.toStatus}`).join('\n'),
    data.returns.join('\n'),
  ]);
}
