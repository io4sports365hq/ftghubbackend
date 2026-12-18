import {test} from 'node:test';
import assert from 'node:assert/strict';
import {validJournalCommand} from './scorekeeper-capture-journal.proposed.js';
import {normalizeRosterCommand} from './scorekeeper-capture-authority.proposed.js';
const command={kind:'record',value:{eventId:'clock1',type:'turnover',subtype:'Shot Clock Violation',
 period:'H2',clockSeconds:14,points:0,result:'recorded',recordedAt:'2026-12-17T00:30:00.000Z',details:{}}};
const allowed=c=>validJournalCommand(c)&&normalizeRosterCommand(c,['101'])===c;
test('only a scoreless, unattributed shot clock violation can be a team turnover',()=>{
 assert.ok(allowed(command));
 for(const patch of [{details:{playerId:'101'}},{details:{playerId:null}},{details:{assistPlayerId:'101'}},
  {details:{onFloorPlayerIds:['101']}},{points:1},{result:'made'},{subtype:'Other'},{subtype:'bad pass'}]){
  assert.equal(allowed({...command,value:{...command.value,...patch}}),false);
 }
 assert.ok(allowed({...command,value:{...command.value,subtype:'bad pass',details:{playerId:'101'}}}));
 assert.ok(allowed({kind:'undo',value:{eventId:command.value.eventId}}));
});
