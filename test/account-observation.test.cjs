const {test}=require('node:test');
const assert=require('node:assert/strict');
const {observeDingTalkAccount}=require('../dist/account-observation');
const {dingtalkChatDriver}=require('../dist/dingtalk-chat-driver');
const row={id:'i',org_id:'o',status:'enabled',credentials_ref:'keychain:dingtalk-chat'};

test('reports current shared CLI status without asserting quota or action permission',async()=>{
 assert.deepEqual(await observeDingTalkAccount(row,async()=>({services:{dws:{ready:true}}})),{authorization:'authenticated',quotas:[]});
 assert.deepEqual(await observeDingTalkAccount(row,async()=>({services:{dws:{ready:false}}})),{authorization:'unknown',quotas:[]});
 assert.deepEqual(await observeDingTalkAccount(row,async()=>{throw new Error('offline');}),{authorization:'unknown',quotas:[]});
});
test('does not probe disabled or differently bound identities',async()=>{
 let calls=0; const probe=async()=>{calls++;return {services:{dws:{ready:true}}};};
 assert.equal((await observeDingTalkAccount({...row,status:'disabled'},probe)).authorization,'unknown');
 assert.equal((await observeDingTalkAccount({...row,credentials_ref:'keychain:other'},probe)).authorization,'unknown');
 assert.equal(calls,0);
 const catalog=dingtalkChatDriver.installCatalog();
 assert.equal(catalog.account_support,'single'); assert.equal(catalog.identity_scope,'shared_cli');
});

test('the registered driver exposes the DWS probe without exposing identity data',async()=>{
 const probes=require('../dist/probe'); const original=probes.probeDingTalkCatalog;
 probes.probeDingTalkCatalog=async()=>({services:{dws:{ready:true}}});
 try { assert.deepEqual(await dingtalkChatDriver.observeAccountQuota(row),{authorization:'authenticated',quotas:[]}); }
 finally { probes.probeDingTalkCatalog=original; }
});
