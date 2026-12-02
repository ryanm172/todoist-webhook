import { createHash } from 'node:crypto';

const label = 'Completed from Todoist';
const dateHeading = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', year: 'numeric', month: 'long', day: 'numeric',
});
const headingPattern = /^[A-Z][a-z]+ \d{1,2}, \d{4}$/u;

export function parseCompletion(event, projectId) {
  const task = event?.event_data;
  const recurring = event?.event_name === 'item:updated'
    && event.event_data_extra?.update_intent === 'item_completed';
  if (String(task?.project_id) !== projectId) return null;
  if (!recurring && event.event_name !== 'item:completed') return null;

  const completedAt = new Date(
    recurring ? event.triggered_at : task.completed_at ?? event.triggered_at,
  );
  const title = typeof task.content === 'string'
    ? task.content.replace(/[\u0000-\u001f\u007f\ue000-\uf8ff]+/gu, ' ').trim()
    : '';
  if (!task.id || !title || !Number.isFinite(completedAt.getTime())) {
    throw new Error('Completion event is missing a task ID, title, or timestamp');
  }
  return { title, date: dateHeading.format(completedAt) };
}

export function planUpdate(doc, tabId, completion, deliveryId) {
  const tab = doc.tabs?.find(t => t.tabProperties?.tabId === tabId)?.documentTab;
  if (!tab?.body?.content?.length || !doc.revisionId) {
    throw new Error('Dev Blog tab or document revision is missing');
  }

  const name = 'todoist_delivery_' + createHash('sha256').update(deliveryId).digest('hex');
  if (Object.hasOwn(tab.namedRanges ?? {}, name)) return null;

  const rows = tab.body.content.map(row => ({
    ...row,
    text: row.paragraph?.elements?.map(element => element.textRun?.content ?? '').join('').trim(),
  }));
  const dates = rows.filter(row => headingPattern.test(row.text ?? '')
    && Number.isFinite(Date.parse(row.text + ' UTC'))
    && row.paragraph?.paragraphStyle?.namedStyleType === 'HEADING_2');
  const existingDate = dates.find(row => row.text === completion.date);
  const terminalIndex = rows.at(-1).endIndex - 1;
  const olderDate = dates.find(row =>
    Date.parse(row.text + ' UTC') < Date.parse(completion.date + ' UTC'));
  const nextDate = existingDate && dates[dates.indexOf(existingDate) + 1];
  const dateEnd = nextDate?.startIndex ?? terminalIndex;
  const existingLabel = existingDate && rows.find(row => row.startIndex >= existingDate.endIndex
    && row.startIndex < dateEnd && row.text === label);

  let index = olderDate?.startIndex ?? terminalIndex;
  let prefix = completion.date + '\n' + label + '\n';
  let suffix = '\n\n';

  if (existingDate && !existingLabel) {
    index = existingDate.endIndex;
    prefix = label + '\n';
    suffix = '\n';
  }
  if (existingLabel) {
    index = existingLabel.endIndex;
    for (const row of rows.slice(rows.indexOf(existingLabel) + 1)) {
      if (row.startIndex >= dateEnd || !row.paragraph?.bullet) break;
      index = row.endIndex;
    }
    prefix = '';
    suffix = '\n';
  }

  // A Docs tab always ends in a newline. If appending after the last
  // paragraph, insert before that newline and start a new paragraph.
  const needsBreak = index > terminalIndex
    || (index === terminalIndex && rows.at(-1).startIndex < terminalIndex);
  index = Math.min(index, terminalIndex);
  if (needsBreak) prefix = '\n' + prefix;
  const taskStart = index + prefix.length;
  const taskEnd = taskStart + completion.title.length;

  const range = (startIndex, endIndex) => ({ startIndex, endIndex, tabId });
  const paragraphStyle = (start, end, namedStyleType) => ({
    updateParagraphStyle: {
      range: range(start, end), paragraphStyle: { namedStyleType }, fields: 'namedStyleType',
    },
  });
  const requests = [
    { insertText: { location: { index, tabId }, text: prefix + completion.title + suffix } },
  ];

  if (!existingDate) {
    const headingStart = index + Number(needsBreak);
    requests.push(paragraphStyle(headingStart, headingStart + completion.date.length, 'HEADING_2'));
  }
  if (!existingLabel) {
    const labelStart = taskStart - label.length - 1;
    requests.push(paragraphStyle(labelStart, labelStart + label.length, 'NORMAL_TEXT'));
    requests.push({
      updateTextStyle: {
        range: range(labelStart, labelStart + label.length),
        textStyle: { bold: true }, fields: 'bold',
      },
    });
  }
  const taskRange = range(taskStart, taskEnd);
  requests.push(
    paragraphStyle(taskStart, taskEnd, 'NORMAL_TEXT'),
    { updateTextStyle: { range: taskRange, textStyle: { bold: false }, fields: 'bold' } },
    { createParagraphBullets: { range: taskRange, bulletPreset: 'BULLET_DISC_CIRCLE_SQUARE' } },
    { createNamedRange: { name, range: taskRange } },
  );
  return { writeControl: { requiredRevisionId: doc.revisionId }, requests };
}
