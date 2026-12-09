import { expect, it } from 'vitest';
import { ownerQueueOverview } from '../src/owner-queue.js';

const time = (day: number, hour: number, minute = 0) => new Date(2026,11,day,hour,minute).toISOString();
const now = new Date(time(8,12));
const none = { started:0, finished:0, builds:0, outcomes:0, approved:0 };

it('reports seven previous local days of activity, with approval separate from landing', () => {
  const result = ownerQueueOverview([
    {id:'A',startedAt:time(1,23,55),outcomeAt:time(2,0,5),approvedAt:time(7,12),finishedAt:time(8,9),
      builds:[time(1,23,56),time(2,0),time(3,12)]},
    {id:'B',startedAt:time(2,9),outcomeAt:time(2,9,20),builds:[time(2,9,1)]},
    {id:'C',startedAt:time(8,8),builds:[time(8,8)],health:'Worker stopped during checks.'},
    {id:'old',startedAt:time(0,0),outcomeAt:time(0,1),builds:[]}, {id:'prepared'},
  ],now);
  expect(result.today).toEqual({...none,date:'2026-12-08',started:1,builds:1,finished:1});
  expect(result.days).toEqual([
    {...none,date:'2026-12-07',approved:1,meanMinutes:null,meanBuilds:null},
    {...none,date:'2026-12-03',builds:1,meanMinutes:null,meanBuilds:null},
    {...none,date:'2026-12-02',started:1,builds:2,outcomes:2,meanMinutes:15,meanBuilds:1.5,issues:[{id:"A",minutes:10,builds:2},{id:"B",minutes:20,builds:1}]},
    {...none,date:'2026-12-01',started:1,builds:1,meanMinutes:null,meanBuilds:null},
  ]);
  expect(result.historyIncomplete).toBe(false);
  expect(result.health).toEqual([{id:'C',detail:'Worker stopped during checks.'}]);
});

it('distinguishes missing history from seven days with no activity', () => {
  const result=ownerQueueOverview([{id:'A',startedAt:null,outcomeAt:time(7,12),finishedAt:time(7,13),builds:null}],now);
  expect(result.days).toEqual([{date:'2026-12-07',started:null,finished:1,outcomes:1,approved:0,builds:null,meanMinutes:null,meanBuilds:null,issues:[{id:'A',minutes:null,builds:null}]}]);
  expect(result.historyIncomplete).toBe(true);
  expect(result.today).toEqual({...none,date:'2026-12-08'});
  expect(ownerQueueOverview([],now)).toMatchObject({days:[],historyIncomplete:false});
  expect(ownerQueueOverview([{id:'C',startedAt:null,finishedAt:null,builds:null,approvedAt:null,outcomeAt:null}],now).today)
    .toEqual({date:'2026-12-08',started:null,finished:null,builds:null,approved:null,outcomes:null});
});
