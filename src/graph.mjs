import {layoutTimeline,LAYOUT_SIZE} from './lib/graph/timeline-model.ts';
// Persisted history is authoritative. Sentinel's timeline layout positions the nodes;
// the store's independent valid/recorded intervals determine actual visibility.
export function graphView(store,id,validAt,knownAt){
 const agent=store.agent(id),history=store.history(id),live=new Set(store.snapshot(id,validAt,knownAt).map(x=>x.id));
 const known=knownAt==null||knownAt===''?Infinity:Date.parse(knownAt);
 const visible=history.filter(x=>x.recorded_from<=known);
 const iso=t=>new Date(t).toISOString();
 const nodes=visible.map(m=>({id:m.id,type:'Memory',title:m.content,summary:m.source,scope:'agent',projectId:null,workspaceId:null,version:1,validFrom:iso(m.valid_from),validTo:m.valid_to==null?null:iso(m.valid_to),recordedAt:iso(m.recorded_from),supersededById:null,changeReason:m.reason,changedBy:null}));
 const ids=new Set(nodes.map(n=>n.id));
 const edges=visible.filter(m=>m.predecessor&&ids.has(m.predecessor)).map(m=>({id:m.id+'-prior',from:m.predecessor,to:m.id,type:'supersedes',validFrom:iso(m.valid_from),validTo:null,changeReason:m.reason}));
 const graph={from:iso(Math.min(agent.created,...visible.map(m=>m.recorded_from))),to:iso(Math.max(Date.now(),...visible.map(m=>m.recorded_from))),truncated:history.length>=1000,nodes,edges};
 const positions=layoutTimeline(graph);
 return {width:LAYOUT_SIZE.width,height:LAYOUT_SIZE.height,agent:{id:agent.id,name:agent.name},nodes:nodes.map(n=>({...n,...positions.get(n.id),live:live.has(n.id)})),edges,truncated:graph.truncated};
}
