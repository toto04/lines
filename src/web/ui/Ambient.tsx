/** The light behind everything: trains passing far away in a dark tunnel. It takes the colour of what you look at. */
import { useEffect, useRef } from "react";
import { calm, useUI } from "../state";

const FRAG = `precision highp float;
uniform vec2 res; uniform float t; uniform vec3 a; uniform vec3 b; uniform float light;
float hash(vec2 p){return fract(sin(dot(p,vec2(12.9898,78.233)))*43758.5453);}
void main(){
  vec2 uv=gl_FragCoord.xy/res; float asp=res.x/res.y; vec2 p=vec2((uv.x-.5)*asp,uv.y-.5);
  vec3 col=vec3(0.);
  for(int i=0;i<6;i++){
    float f=float(i);
    float bend=sin(p.x*(.55+f*.13)+t*(.05+f*.013)+f*1.9)*(.16+f*.02)+sin(p.x*1.7-t*.04+f)*.035;
    float y=p.y-bend-(f-2.5)*.13;
    float glow=.0021/(abs(y)+.0045);
    float train=pow(max(0.,sin(p.x*1.15-t*(.35+f*.09)+f*2.4)),26.);
    float haze=.017/(abs(y)+.11);
    vec3 c=mix(a,b,fract(f*.37+.1));
    col+=c*(glow*(.10+train*1.5)+haze*.30);
  }
  float edge=smoothstep(1.15,.2,length(p*vec2(.75,1.)));
  col*=.38+.62*edge;
  col+=(hash(gl_FragCoord.xy+t)-.5)/160.;
  float m=clamp(max(col.r,max(col.g,col.b)),0.,1.);
  gl_FragColor=vec4(col,light>.5?m*.55:m);
}`;

const probe = (v: string): [number, number, number] => {
  const c = document.createElement("canvas").getContext("2d");
  if (!c) return [0.3, 0.5, 1];
  c.fillStyle = v;
  c.fillRect(0, 0, 1, 1);
  const [r = 0, g = 0, b = 0] = c.getImageData(0, 0, 1, 1).data;
  return [r / 255, g / 255, b / 255];
};
export const cssVar = (n: string) => getComputedStyle(document.documentElement).getPropertyValue(n).trim() || "#5b8cff";

export function Ambient() {
  const ref = useRef<HTMLCanvasElement>(null);
  const aim = useRef<[string, string]>(["--links", "--webeep"]);
  const sel = useUI((s) => s.sel);
  const view = useUI((s) => s.view);
  const model = useUI((s) => s.model);
  const plan = useUI((s) => s.plan);

  const id = view === "plans" ? plan : sel && model ? model.planOf(sel) : null;
  const color = id ? model?.plans.get(id)?.color : null;
  aim.current = color ? [`--${color}`, "--links"] : ["--links", "--webeep"];

  useEffect(() => {
    const el = ref.current;
    const gl = el?.getContext("webgl", { alpha: true, premultipliedAlpha: false, antialias: false, powerPreference: "low-power" });
    if (!el || !gl) return;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type) as WebGLShader;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      return s;
    };
    const pr = gl.createProgram() as WebGLProgram;
    gl.attachShader(pr, sh(gl.VERTEX_SHADER, "attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}"));
    gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) return;
    // biome-ignore lint/correctness/useHookAtTopLevel: a WebGL call, not a hook
    gl.useProgram(pr);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.bindAttribLocation(pr, 0, "p");
    gl.vertexAttribPointer(gl.getAttribLocation(pr, "p"), 2, gl.FLOAT, false, 0, 0);
    const u = (n: string) => gl.getUniformLocation(pr, n);
    const [uRes, uT, uA, uB, uL] = [u("res"), u("t"), u("a"), u("b"), u("light")];

    const size = () => {
      // Soft light doesn't need sharp pixels.
      el.width = Math.max(2, Math.round(innerWidth * 0.6));
      el.height = Math.max(2, Math.round(innerHeight * 0.6));
      gl.viewport(0, 0, el.width, el.height);
    };
    size();
    let a = probe(cssVar(aim.current[0]));
    let b = probe(cssVar(aim.current[1]));
    let raf = 0;
    let last = 0;
    // Reading a colour back is slow, so each one is read once per theme.
    const theme = matchMedia("(prefers-color-scheme: light)");
    const known = new Map<string, [number, number, number]>();
    const color = (v: string) => known.get(v) ?? (known.set(v, probe(cssVar(v))), known.get(v) as [number, number, number]);
    const forget = () => known.clear();
    theme.addEventListener("change", forget);
    const draw = (now: number) => {
      raf = requestAnimationFrame(draw);
      // 30 frames a second is plenty for something this slow.
      if (document.hidden || now - last < 32) return;
      last = now;
      const to = aim.current.map(color) as [[number, number, number], [number, number, number]];
      const lerp = (x: number[], y: number[]) => x.map((v, i) => v + ((y[i] ?? v) - v) * 0.045) as [number, number, number];
      a = lerp(a, to[0]);
      b = lerp(b, to[1]);
      gl.uniform2f(uRes, el.width, el.height);
      gl.uniform1f(uT, now / 1000 + 40);
      gl.uniform3f(uA, ...a);
      gl.uniform3f(uB, ...b);
      gl.uniform1f(uL, theme.matches ? 1 : 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (calm.matches) cancelAnimationFrame(raf);
    };
    raf = requestAnimationFrame(draw);
    addEventListener("resize", size);
    return () => {
      cancelAnimationFrame(raf);
      theme.removeEventListener("change", forget);
      removeEventListener("resize", size);
    };
  }, []);
  return <canvas ref={ref} className="ambient" aria-hidden="true" />;
}
