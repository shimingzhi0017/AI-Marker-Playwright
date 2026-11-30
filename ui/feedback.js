import katex from './katex/katex.mjs';
const mathOptions={throwOnError:true,trust:false,output:'mathml',maxExpand:200};
function mathNode(expression) {
  const span=document.createElement('span');
  try{katex.render(expression,span,mathOptions);}catch{span.textContent=expression;}
  return span;
}
function inline(target,text) {
  const pattern=/\\\(([\s\S]*?)\\\)|\\\[([\s\S]*?)\\\]|\$\$([\s\S]*?)\$\$|\$([^$\n]+)\$/g;
  let previous=0;
  for(const match of text.matchAll(pattern)) {
    plain(target,text.slice(previous,match.index));
    target.append(mathNode(match.slice(1).find(x=>x!==undefined)));
    previous=match.index+match[0].length;
  }
  plain(target,text.slice(previous));
}
const formulaCharacter=char=>/^[A-Za-z0-9\s\[\]().+\-−–*/=<>≤≥,·^_|'°₀-₉⁰¹²³⁴⁵⁶⁷⁸⁹∑ΣΔ]$/u.test(char);
const startCommand=/\\(?:text|mathrm|mathbf|mathit|operatorname)\s*\{|\\(?:frac|dfrac|tfrac|sqrt|left|right|times|cdot|div|le|ge|leq|geq|neq|ne|approx|equiv|sim|propto|pm|mp|Delta|nabla|partial|infty|sum|prod|int|sin|cos|tan|cot|sec|csc|arcsin|arccos|arctan|ln|log|exp|lim|vec|hat|bar|overline|underline|tilde|dot|ddot|circ|degree|mu|alpha|beta|gamma|delta|theta|vartheta|lambda|pi|rho|sigma|tau|phi|varphi|omega|Omega|varepsilon|epsilon|eta|zeta|kappa|nu|xi|psi|Rightarrow|Leftarrow|Leftrightarrow|rightarrow|leftarrow|leftrightarrow|to|gets|angle|perp|parallel|triangle)(?![A-Za-z])|\\[,;!]/g;

function normalizeEscapedNewlines(text){
  return String(text || '')
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g,'')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,'')
    .replace(/\\n(?![A-Za-z])/g,'\n');
}

function appendText(target,text){
  if(text)target.append(document.createTextNode(text));
}

function findClosingBrace(str,openIdx){
  if(str[openIdx]!=='{')return -1;
  let depth=0;
  for(let i=openIdx;i<str.length;i++){
    if(str[i]==='{')depth++;
    else if(str[i]==='}'){depth--;if(depth===0)return i+1;}
  }
  return -1;
}

function findOpeningBrace(str,closeIdx,minIdx){
  if(str[closeIdx]!=='}')return -1;
  let depth=0;
  for(let i=closeIdx;i>=minIdx;i--){
    if(str[i]==='}')depth++;
    else if(str[i]==='{'){depth--;if(depth===0)return i;}
  }
  return -1;
}

function normalizeBareMath(raw){
  return raw
    .replace(/[−–]/g,'-')
    .replace(/≤/g,'\\le ')
    .replace(/≥/g,'\\ge ')
    .replace(/Δ/g,'\\Delta ')
    .replace(/·/g,'\\cdot ')
    .replace(/[∑Σ]/g,'\\sum ')
    .replace(/°/g,'^\\circ ')
    .replace(/[₀-₉]/g,c=>'_'+('₀₁₂₃₄₅₆₇₈₉'.indexOf(c)))
    .replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]/g,c=>'^'+('⁰¹²³⁴⁵⁶⁷⁸⁹'.indexOf(c)))
    .replace(/([_^])\{([^{}\\]*[\u4e00-\u9fff][^{}\\]*)\}/gu,'$1{\\text{$2}}');
}

// Some model/rubric outputs contain raw LaTeX without delimiters. Keep the
// surrounding explanation as text, while scanning balanced brace groups safely.
function plainBare(target,text) {
  let previous=0;
  for(const match of text.matchAll(startCommand)) {
    if(match.index<previous)continue;
    if(match.index>=2 && /[A-Za-z]:$/.test(text.slice(match.index-2,match.index)))continue;
    let start=match.index;
    let end=match.index+match[0].length;
    if(match[0].endsWith('{')){
      const closed=findClosingBrace(text,end-1);
      if(closed>0)end=closed;
    }
    const expandRight=()=>{
      while(end<text.length){
        const rest=text.slice(end);
        const textCmd=rest.match(/^\\(?:text|mathrm|mathbf|mathit|operatorname)\s*\{/);
        if(textCmd){
          const closed=findClosingBrace(text,end+textCmd[0].length-1);
          if(closed<0)break;
          end=closed;
          continue;
        }
        const cmd=rest.match(/^(?:\\[A-Za-z]+|\\[,;!])/);
        if(cmd){end+=cmd[0].length;continue;}
        if(text[end]==='{'){
          const closed=findClosingBrace(text,end);
          if(closed<0||/[，。；：！？]/u.test(text.slice(end+1,closed-1)))break;
          end=closed;
          continue;
        }
        if(formulaCharacter(text[end])){end++;continue;}
        break;
      }
    };
    const expandLeft=()=>{
      while(start>previous){
        if(text[start-1]==='}'){
          const openIdx=findOpeningBrace(text,start-1,previous);
          if(openIdx<0||/[，。；：！？]/u.test(text.slice(openIdx+1,start-1)))break;
          start=openIdx;
          const cmdBefore=text.slice(previous,start).match(/\\[A-Za-z]+\s*$/);
          if(cmdBefore)start-=cmdBefore[0].length;
          continue;
        }
        if(text[start-1]==='{'){
          const closeAfter=findClosingBrace(text,start-1);
          if(closeAfter>=end && !/[，。；：！？]/u.test(text.slice(start,closeAfter-1))){
            start=start-1;
            end=Math.max(end,closeAfter);
            const cmdBefore=text.slice(previous,start).match(/\\[A-Za-z]+\s*$/);
            if(cmdBefore)start-=cmdBefore[0].length;
            continue;
          }
          break;
        }
        const cmdBefore=text.slice(previous,start).match(/(?:\\[A-Za-z]+|\\[,;!])$/);
        if(cmdBefore){start-=cmdBefore[0].length;continue;}
        if(formulaCharacter(text[start-1])){start--;continue;}
        break;
      }
    };
    expandRight();
    expandLeft();
    expandRight();
    while(start<end&&/[\s,.]/u.test(text[start]))start++;
    while(end>start&&/[\s,.]/u.test(text[end-1]))end--;
    if(start>=end)continue;
    appendText(target,text.slice(previous,start));
    target.append(mathNode(normalizeBareMath(text.slice(start,end))));
    previous=end;
  }
  appendText(target,text.slice(previous));
}
function plain(target,text) {
  const expression=/\b([A-Za-z](?:_(?:\{[A-Za-z0-9]+\}|[A-Za-z0-9]))?(?:\^(?:\{[A-Za-z0-9]+\}|[0-9]))?)\/\(([A-Za-z0-9]+)\)/g;
  let previous=0;
  for(const match of text.matchAll(expression)) {
    plainBare(target,text.slice(previous,match.index));
    target.append(mathNode(`\\frac{${match[1]}}{${match[2]}}`));
    previous=match.index+match[0].length;
  }
  plainBare(target,text.slice(previous));
}
export function renderInlineFeedback(target,text) {
  target.replaceChildren();
  const normalized=normalizeEscapedNewlines(text);
  if(!normalized)return;
  inline(target,normalized);
}
export function renderFeedback(target,text) {
  target.replaceChildren();target.classList.add('formatted-feedback');
  const lines=normalizeEscapedNewlines(text).replace(/\s+(?=(?:第\s*[（(]\d+[）)]\s*问|[（(]\d+[）)]\s*满分|总分\s*[:：=]))/gu,'\n').split(/\n+/).filter(x=>x.trim());
  for(const line of lines){const p=document.createElement('p');renderInlineFeedback(p,line.trim().replace(/^[-*]\s+/,''));target.append(p);}
}
