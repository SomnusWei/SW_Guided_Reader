import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import {runInNewContext} from 'node:vm';

test('front/back matter stays distinct from numbered parts and chapters',()=>{
  const source=fs.readFileSync(new URL('../src/reader_service/static/app.js',import.meta.url),'utf8');
  const fn=source.slice(source.indexOf('function isAuxiliaryOutlineRoot('),source.indexOf('function makeAuxiliaryOutlineGroup('));
  const isAuxiliary=runInNewContext(`${fn}; isAuxiliaryOutlineRoot`);
  for(const title of ['封面','书名','版权','附录1 各类保险学说','主要参考文献','再版后记','第三版后记']) assert.equal(isAuxiliary({title}),true,title);
  for(const title of ['第一篇 保险基础','第六章 保险公司','第一节 风险概述']) assert.equal(isAuxiliary({title}),false,title);
});

test('known PDF page is enough for navigation, no exact learning range gate',()=>{
  const source=fs.readFileSync(new URL('../src/reader_service/static/screens.js',import.meta.url),'utf8');
  const fn=source.slice(source.indexOf('  function source(n,'),source.indexOf('  async function loadMap('));
  let destination;
  const make=runInNewContext(`${fn}; source`,{selectedBook:'book',read:(_book,target)=>destination=target,
    action:(text,click)=>({textContent:text,click})});
  const partial=make({start_page:349,resolution_state:'PARTIAL'},'附录');
  assert.equal(partial.disabled,false);partial.click();assert.equal(destination.page,349);
  const unknown=make({start_page:null,resolution_state:'UNRESOLVED'},'附录');
  assert.equal(unknown.disabled,true);assert.match(unknown.textContent,/附录.*待核实/);
});

test('directory mode follows real geometry and never resizes the page',()=>{
  const source=fs.readFileSync(new URL('../src/reader_service/static/app.js',import.meta.url),'utf8');
  const constants=source.slice(source.indexOf('const DIRECTORY_PANE_WIDTH'),source.indexOf('const ASSISTANT_PROVIDER_LABELS'));
  const fn=source.slice(source.indexOf('function computeDirectoryMode('),source.indexOf('function evaluateDirectoryMode('));
  const mode=runInNewContext(`${constants}${fn}; computeDirectoryMode`);
  // Wide screen at 100% zoom: the idle left canvas already fits the pane.
  assert.equal(mode({viewerWidth:1903,pageCssWidth:920}),'margin');
  assert.equal(mode({viewerWidth:1583,pageCssWidth:920}),'margin');
  // Medium screen: pane plus unchanged 920px page still fit side by side.
  assert.equal(mode({viewerWidth:1423,pageCssWidth:920}),'split');
  // 1280-class screen: narrowing would shrink the rendered page, so never overlay.
  assert.equal(mode({viewerWidth:1263,pageCssWidth:920}),'navigation');
  assert.equal(mode({viewerWidth:1007,pageCssWidth:920}),'navigation');
  // High zoom: the same viewer width cannot fit the grown page next to the pane.
  assert.equal(mode({viewerWidth:1583,pageCssWidth:1380}),'navigation');
  // Inline teaching reserve shrinks the usable width below split safety.
  assert.equal(mode({viewerWidth:1583,pageCssWidth:920,inlineReserve:332}),'navigation');
  // Re-evaluating inside split mode compares against the un-split width and stays put.
  assert.equal(mode({viewerWidth:1095,pageCssWidth:920,splitActive:true}),'split');
  assert.equal(mode({viewerWidth:1903,pageCssWidth:920,splitActive:false}),'margin');
});

test('当前阅读路径上的章节不允许收起，其余可以',()=>{
  const source=fs.readFileSync(new URL('../src/reader_service/static/app.js',import.meta.url),'utf8');
  const fn=source.slice(source.indexOf('function isOutlineAncestor('),source.indexOf('// Progressive collapse:'));
  /*
    用户 2026-12-10 报「第七章脾胃系病证的收起点击无效」。
    排查结果：不是 bug，是设计限制 —— 当前正在读的章节不允许折叠，
    否则「你在这儿」的高亮会在目录里消失。

    这里锁住这条判断本身，防止以后被误改成"全部都能折"或"全部都不能折"。
  */
  const kinship={byId:new Map([
    ['ch7',{outline_node_id:'ch7',parent_id:'part2'}],
    ['sec1',{outline_node_id:'sec1',parent_id:'ch7'}],
    ['part2',{outline_node_id:'part2',parent_id:'ROOT'}],
    ['ch8',{outline_node_id:'ch8',parent_id:'part2'}],
  ])};
  const isAncestor=runInNewContext(`${fn}; isOutlineAncestor`,{state:{outlineKinship:kinship}});

  // 正在读第一节（属于第七章，第七章属于下篇）
  const currentId='sec1';
  assert.equal(isAncestor('ch7',currentId),true,'第七章是当前章节的祖先 → 应锁定');
  assert.equal(isAncestor('part2',currentId),true,'下篇也是祖先 → 应锁定');
  assert.equal(isAncestor('ch8',currentId),false,'第八章不在当前路径上 → 可收起');
  /*
    注意：isOutlineAncestor 把"节点自己"也算在内（循环第一步就命中自身）。
    这是有意的 —— 当前正在读的那一节如果收起来，它自己就从目录里消失了，
    和"当前位置不能折叠"是同一个约束。
  */
  assert.equal(isAncestor('sec1',currentId),true,'节点自己也算当前路径 → 同样锁定');

  // 没有 kinship 时一律不锁（避免误伤）
  const noKinship=runInNewContext(`${fn}; isOutlineAncestor`,{state:{outlineKinship:null}});
  assert.equal(noKinship('ch7','sec1'),false);
});
