import assert from 'node:assert/strict';
import { it } from 'node:test';

import { describeRepeat } from '@/lib/memory/repeat';

it('says in words how a reminder repeats', () => {
  assert.equal(describeRepeat('FREQ=DAILY'), 'Repeats every day');
  assert.equal(describeRepeat('RRULE:FREQ=WEEKLY;BYDAY=MO,WE'), 'Repeats every week on Mon, Wed');
  assert.equal(describeRepeat('FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=5'), 'Repeats every 2 months');
  assert.equal(describeRepeat('FREQ=MINUTELY;INTERVAL=30'), 'Repeats');
});
