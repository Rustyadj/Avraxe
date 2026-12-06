import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { rankMemories } from './lib/knowledge/retrieval-ranking.ts';
import { assembleContext } from './lib/neural-engine/context-assembly.ts';

export function openStore(path) {
 if(path!==':memory:') mkdirSync(dirname(path),{recursive:true,mode:0o700});
 const db=new DatabaseSync(path);
 db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS agents(id TEXT PRIMARY KEY,name TEXT NOT NULL,role TEXT NOT NULL,personality TEXT NOT NULL,created INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS memory(id TEXT PRIMARY KEY,logical_id TEXT NOT NULL,agent_id TEXT NOT NULL REFERENCES agents(id),content TEXT NOT NULL,source TEXT NOT NULL,reason TEXT NOT NULL,valid_from INTEGER NOT NULL,valid_to INTEGER,recorded_from INTEGER NOT NULL,recorded_to INTEGER,predecessor TEXT REFERENCES memory(id));
 CREATE INDEX IF NOT EXISTS memory_scope_time ON memory(agent_id,recorded_from,recorded_to,valid_from,valid_to);
 CREATE TABLE IF NOT EXISTS experiences(id TEXT PRIMARY KEY,agent_id TEXT NOT NULL REFERENCES agents(id),objective TEXT NOT NULL,outcome TEXT NOT NULL,success INTEGER NOT NULL,evidence TEXT NOT NULL,created INTEGER NOT NULL);
 `);
 const now=()=>Math.max(Date.now(),Number(db.prepare('SELECT max(recorded_from) AS t FROM memory').get().t??0));
 function agent(id){const a=db.prepare('SELECT * FROM agents WHERE id=?').get(id);if(!a)throw new Error('Agent not found');return a}
 function str(x,label,max=4000){if(typeof x!=='string'||!x.trim()||x.length>max)throw new Error(label+' must be nonempty and at most '+max+' characters');return x.trim()}
 function time(x,def){if(x===undefined||x===null||x==='')return def;let t=typeof x==='number'?x:Date.parse(x);if(!Number.isSafeInteger(t)||t<0)throw new Error('Invalid timestamp');return t}
 function createAgent(v){const a={id:randomUUID(),name:str(v.name,'Name',100),role:str(v.role,'Role',200),personality:str(v.personality??'Resourceful, accurate, independent','Personality',2000),created:now()};db.prepare('INSERT INTO agents VALUES(?,?,?,?,?)').run(a.id,a.name,a.role,a.personality,a.created);return a}
 function observe(id,v){agent(id);const stamp=now(),uid=randomUUID();const row={id:uid,logical_id:uid,agent_id:id,content:str(v.content,'Content'),source:str(v.source,'Source',500),reason:'Observation',valid_from:time(v.validFrom,stamp),valid_to:null,recorded_from:stamp,recorded_to:null,predecessor:null};insert(row);return row}
 function insert(r){db.prepare('INSERT INTO memory VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(r.id,r.logical_id,r.agent_id,r.content,r.source,r.reason,r.valid_from,r.valid_to,r.recorded_from,r.recorded_to,r.predecessor)}
 function correct(id,memoryId,v){agent(id);const content=str(v.content,'Content'),source=str(v.source,'Source',500),reason=str(v.reason,'Reason',1000);db.exec('BEGIN IMMEDIATE');try{const old=db.prepare('SELECT * FROM memory WHERE id=? AND agent_id=? AND recorded_to IS NULL').get(memoryId,id);if(!old)throw new Error('Current memory version not found');const stamp=Math.max(now(),old.recorded_from+1);const effective=time(v.validFrom,old.valid_from);if(effective<old.valid_from||(old.valid_to!==null&&effective>=old.valid_to))throw new Error('Correction outside current validity interval');db.prepare('UPDATE memory SET recorded_to=? WHERE id=?').run(stamp,old.id);if(effective>old.valid_from)insert({...old,id:randomUUID(),valid_to:effective,recorded_from:stamp,recorded_to:null,predecessor:old.id});const next={...old,id:randomUUID(),content,source,reason,valid_from:effective,recorded_from:stamp,recorded_to:null,predecessor:old.id};insert(next);db.exec('COMMIT');return next}catch(e){db.exec('ROLLBACK');throw e}}
 function snapshot(id,validAt,knownAt){agent(id);const valid=time(validAt,now()),known=time(knownAt,now());return db.prepare('SELECT * FROM memory WHERE agent_id=? AND valid_from<=? AND (valid_to IS NULL OR valid_to>?) AND recorded_from<=? AND (recorded_to IS NULL OR recorded_to>?) ORDER BY recorded_from DESC,id').all(id,valid,valid,known,known)}
 function history(id){agent(id);return db.prepare('SELECT * FROM memory WHERE agent_id=? ORDER BY recorded_from DESC,id LIMIT 1000').all(id)}
 function recall(id,query,validAt,knownAt){str(query,'Query',4000);const items=snapshot(id,validAt,knownAt).map(m=>({...m,scope:'agent',tags:[],pinned:false,confidence:null,importanceScore:null,valueScore:null,createdAt:new Date(m.recorded_from),validFrom:new Date(m.valid_from),validTo:m.valid_to===null?null:new Date(m.valid_to)}));return rankMemories(query,items,{limit:10,relativeFloor:0.6})}
 function experience(id,v){agent(id);if(typeof v.success!=='boolean')throw new Error('Success must be a boolean');const row={id:randomUUID(),agent_id:id,objective:str(v.objective,'Objective'),outcome:str(v.outcome,'Outcome'),success:v.success?1:0,evidence:str(v.evidence,'Owner-attested evidence'),created:now()};db.prepare('INSERT INTO experiences VALUES(?,?,?,?,?,?,?)').run(row.id,id,row.objective,row.outcome,row.success,row.evidence,row.created);return row}
 return {db,agent,createAgent,observe,correct,snapshot,history,recall,experience,context(id,q){return assembleContext({memories:recall(id,q).map(r=>r.memory)})},agents(){return db.prepare('SELECT * FROM agents ORDER BY created').all()},experiences(id){agent(id);return db.prepare('SELECT * FROM experiences WHERE agent_id=? ORDER BY created DESC').all(id)},close(){db.close()}}
}
