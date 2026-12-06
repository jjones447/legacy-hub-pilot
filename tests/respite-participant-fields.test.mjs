import test from 'node:test';import assert from 'node:assert/strict';
import {validateRespiteParticipantDetails as validate,RESPITE_PARTICIPANT_FIELDS as fields,respiteParticipantQuestions} from '../functions/_lib/respite-participant-fields.mjs';
const fixture=()=>Object.fromEntries([...Object.entries(fields).map(([k,[,required]])=>[k,k==='emergency_phone'?'+1 (555) 010-1234':required?'Fictional':'']),['personal_care_help',false],['medication_help',false]]);
test('reusable participant details preserve retained question bounds and normalize text without mutation',()=>{const x=fixture();x.participant_name=' Fictional person ';const r=validate(x);assert.equal(r.participant_name,'Fictional person');assert.equal(x.participant_name,' Fictional person ');assert.equal(Object.keys(r).length,15);});
test('caregiver identity/contact, selected session and acknowledgments cannot enter participant data',()=>{for(const patch of [{caregiver_id:'owner'},{caregiver_name:'Fictional'},{contact_email:'test@example.invalid'},{event_id:'session'},{first_time:true},{caregiver_onsite:true},{privacy_ack:true}])assert.equal(validate({...fixture(),...patch}),null);});
test('conditional care explanation and phone/age/boolean bounds are strict',()=>{for(const patch of [{personal_care_help:true},{age:'-1'},{age:'1000'},{emergency_phone:'123'},{medication_help:'No'},{mobility:'x'.repeat(601)},{participant_name:'line\nbreak'}])assert.equal(validate({...fixture(),...patch}),null);assert.ok(validate({...fixture(),personal_care_help:true,personal_care_detail:'Fictional support',age:'80'}));});
test('missing and accessor values fail closed without invoking getters',()=>{const x=fixture();delete x.mobility;assert.equal(validate(x),null);let called=false;const y=fixture();Object.defineProperty(y,'participant_name',{get(){called=true;return 'Fictional';}});assert.equal(validate(y),null);assert.equal(called,false);});

test('textarea answers preserve line breaks and normalize CRLF within the existing limits', () => {
  for (const { key, maxLength, type } of respiteParticipantQuestions()) {
    if (type !== 'textarea') continue;
    const multiline = 'Uses a walker.\nNeeds a ramp.';
    assert.equal(validate({ ...fixture(), [key]: multiline })?.[key], multiline, key);
    assert.equal(validate({ ...fixture(), [key]: multiline.replace('\n', '\r\n') })?.[key], multiline, key);
    const atLimit = 'x'.repeat(maxLength - 2) + '\ny';
    assert.equal(validate({ ...fixture(), [key]: atLimit })?.[key], atLimit, key);
    for (const value of [atLimit + 'x', 'a\tb', 'a\rb', 'a\u0000b', 'a\u001fb', 'a\u007fb']) {
      assert.equal(validate({ ...fixture(), [key]: value }), null, key);
    }
  }
  for (const key of ['participant_name', 'age', 'relationship', 'emergency_name', 'emergency_relationship', 'emergency_phone']) {
    assert.equal(validate({ ...fixture(), [key]: '12\n34' }), null, key);
  }
});
