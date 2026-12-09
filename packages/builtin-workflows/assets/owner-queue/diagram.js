'use strict';
const view = document.getElementById('diagram');
const owner = location.origin;
const send = message => parent.postMessage(message, owner);
let generation = 0;
window.addEventListener('message', async event => {
  if (event.source !== parent || event.origin !== owner || event.data?.type !== 'diagram-source') return;
  const { source, theme } = event.data;
  if (typeof source !== 'string') return;
  const current = ++generation;

  document.documentElement.style.colorScheme = theme === 'dark' ? 'dark' : 'light';
  try {
    const dark = theme === 'dark';
    const color = (key, light, night) => {
      const value = event.data.colors?.[key];
      return typeof value === 'string' && /^#[0-9a-f]{3,8}$/i.test(value.trim()) ? value.trim() : dark ? night : light;
    };
    const surface = color('surface','#fff','#172228'), ink = color('ink','#192a36','#eff5f6');
    const line = color('line','#d4dfe3','#34454d'), action = color('action','#155753','#a0dbd1');
    const background = color('background','#f8fafb','#11191e');
    const fontFamily = event.data.fontFamily || '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    const fontSize = Number.isFinite(event.data.fontSize) ? event.data.fontSize : 16;
    mermaid.initialize({ startOnLoad:false, securityLevel:'strict', suppressErrorRendering:true, theme:'base',
      fontFamily, fontSize, architecture:{fontSize}, sequence:{actorFontSize:fontSize,messageFontSize:fontSize},
      themeVariables:{ darkMode:dark, fontFamily, fontSize:fontSize+'px', background:surface,
        primaryColor:surface, secondaryColor:background, tertiaryColor:surface,
        primaryTextColor:ink,secondaryTextColor:ink,tertiaryTextColor:ink,textColor:ink,titleColor:ink,
        primaryBorderColor:line,secondaryBorderColor:line,tertiaryBorderColor:line,
        nodeBkg:surface,nodeBorder:line,nodeTextColor:ink,clusterBkg:background,clusterBorder:line,
        lineColor:action,defaultLinkColor:action,arrowheadColor:action,edgeLabelBackground:surface,
        actorBkg:surface,actorBorder:line,actorTextColor:ink,actorLineColor:action,
        signalColor:action,signalTextColor:ink,labelBoxBkgColor:surface,labelTextColor:ink,
        noteBkgColor:background,noteTextColor:ink,noteBorderColor:line,
        archEdgeColor:action,archEdgeArrowColor:action,archGroupBorderColor:line },
    });
    document.documentElement.style.color = ink;
    const {svg} = await mermaid.render('figure-' + current, source);
    if (current !== generation) return;
    view.innerHTML = svg;
    for (const link of view.querySelectorAll('a')) {
      const group = document.createElementNS('http://www.w3.org/2000/svg','g');
      for (const name of ['class','id','transform','style']) {
        if (link.hasAttribute(name)) group.setAttribute(name,link.getAttribute(name));
      }
      group.append(...link.childNodes);
      link.replaceWith(group);
    }
    const root = view.querySelector('svg');
    const {width,height} = root.viewBox.baseVal;
    if (!(width > 0 && height > 0)) throw Error('The diagram has no visible dimensions.');
    root.style.maxWidth = 'none';
    root.style.width = Math.ceil(width)+'px';
    root.style.height = Math.ceil(height)+'px';
    // Architecture uses embedded glyphs and labels with hardcoded colors.
    for (const label of root.querySelectorAll('.architecture-service-label, .architecture-services text, .architecture-groups text')) label.style.fill = ink;
    for (const icon of root.querySelectorAll('.architecture-services svg, .architecture-groups svg')) {
      icon.style.color = action;
      for (const part of icon.querySelectorAll('path,rect,circle,ellipse,line,polygon,polyline')) {
        const paint = getComputedStyle(part);
        for (const property of ['fill','stroke']) {
          const value = paint[property];
          if (value !== 'none' && value !== 'transparent') {
            part.style[property] = value === 'rgb(255, 255, 255)' ? ink : background;
          }
        }
      }
    }
    send({type:'diagram-size', width:Math.ceil(width), height:Math.ceil(height)});
  } catch (error) {
    if (current !== generation) return;
    const message = error instanceof Error ? error.message : 'Could not render this diagram.';
    const alert = document.createElement('p');
    alert.setAttribute('role','alert'); alert.textContent = message;
    view.replaceChildren(alert);
    send({type:'diagram-error',message});
  }
});
send({ type: 'diagram-ready' });
