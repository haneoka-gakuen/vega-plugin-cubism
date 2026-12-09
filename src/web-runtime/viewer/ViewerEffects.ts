/** Normalized controls shared by the live monitor and fixed-frame exports. */
export const viewerEffectKeys = [
  "gradient",
  "blur",
  "tilt",
  "lens",
  "brightness",
  "contrast",
  "saturation",
  "temperature",
  "isolate",
  "bottomLight",
  "topLight",
  "softLight",
  "bloom",
  "rim",
  "tears",
  "vignette",
  "aberration",
  "grain",
  "scanlines",
  "dust",
  "frost",
  "droplets",
  "halftone",
  "posterize",
  "pixelate",
  "rain",
  "snow",
  "petals",
  "bokeh",
  "stars",
  "leak",
  "rays",
  "glitch",
] as const;
export type ViewerEffectKey = (typeof viewerEffectKeys)[number];
export type ViewerEffects = Partial<Record<ViewerEffectKey, number>> & {
  strength?: number;
  animated?: boolean;
  direction?: "vertical" | "horizontal" | "radial";
  gradientColor?: string;
  isolateColor?: string;
  lightColor?: string;
  rimColor?: string;
};

const vertex = `#version 300 es
out vec2 uv;
void main(){
  vec2 p=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2));
  uv=vec2(p.x,1.-p.y);
  gl_Position=vec4(p*2.-1.,0.,1.);
}`;

const fragment = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 outColor;
uniform sampler2D actor,backdrop;
uniform vec2 size;
uniform float time,strength,amount[${viewerEffectKeys.length}];
uniform int direction;
uniform vec4 eyes;
uniform vec3 gradientColor,isolateColor,lightColor,rimColor;
${viewerEffectKeys.map((key, i) => "#define fx_" + key + " amount[" + i + "]").join("\n")}
float hash(vec2 p){vec3 q=fract(p.xyx*.1031);q+=dot(q,q.yzx+33.33);return fract((q.x+q.y)*q.z);}
float lum(vec3 c){return dot(c,vec3(.2126,.7152,.0722));}
vec4 sampleLayer(sampler2D tex,vec2 p){
  if(any(lessThan(p,vec2(0)))||any(greaterThan(p,vec2(1))))return vec4(0);
  return texture(tex,p);
}
vec4 around(sampler2D tex,vec2 p,float radius){
  vec4 sum=sampleLayer(tex,p)*2.;
  for(int i=0;i<12;i++){
    float a=float(i)*2.399963;
    vec2 d=vec2(cos(a),sin(a))*sqrt((float(i)+.5)/12.)*radius*size.y/size;
    sum+=sampleLayer(tex,p+d);
  }
  return sum/14.;
}
vec4 over(vec4 fg,vec4 bg){return fg+bg*(1.-fg.a);}
vec4 base(vec2 p){return over(sampleLayer(actor,p),sampleLayer(backdrop,p));}
float particles(vec2 p,float density,float velocity,int kind){
  p.x+=sin(p.y*4.+time*.7)*.026;
  p.y-=time*velocity;
  vec2 grid=p*density;
  vec2 cell=floor(grid);
  float n=hash(cell);
  vec2 q=fract(grid)-.5+(vec2(n,hash(cell+19.))-.5)*.54;
  if(kind==0){q.x+=q.y*.26;return (1.-smoothstep(.006,.027,abs(q.x)))*(1.-smoothstep(.09,.38,abs(q.y)));}
  if(kind==1)return 1.-smoothstep(.014,.025+n*.05,length(q));
  if(kind==2){
    float a=n*6.28+time*1.3;
    q=mat2(cos(a),sin(a),-sin(a),cos(a))*q;
    q.x*=1.5+abs(sin(time+n))*2.;
    return 1.-smoothstep(.075,.1,length(q));
  }
  if(kind==3)return (1.-smoothstep(.02,.20,length(q)))*(.4+.6*n);
  return (1.-smoothstep(.002,.013,abs(q.x*q.y)))*(1.-smoothstep(.01,.13,length(q)))*(.5+.5*sin(time*2.+n*16.));
}
void main(){
  vec2 aspect=vec2(size.x/size.y,1.);
  vec2 centered=(uv-.5)*aspect;
  float radius=length(centered);
  float angle=fx_tilt*3.14159265;
  vec2 p=mat2(cos(angle),sin(angle),-sin(angle),cos(angle))*centered;
  p=p*(1.+fx_lens*dot(p,p)*.55)/aspect+.5;
  if(fx_glitch>0.){
    float g=hash(vec2(floor(p.y*60.),floor(time*12.)));
    if(g>.91)p.x+=(g-.95)*fx_glitch*2.;
  }
  if(fx_pixelate>0.){
    vec2 cells=size/max(1.,size.y*fx_pixelate*.038);
    p=(floor(p*cells)+.5)/cells;
  }
  vec2 weather=uv*aspect;
  float frostNoise=hash(floor(weather*280.));
  if(fx_droplets>0.){
    vec2 grid=(weather-vec2(0.,time*.035))*14.;
    vec2 q=fract(grid)-.5;
    float n=hash(floor(grid));
    q+=(vec2(n,hash(floor(grid)+5.))-.5)*.55;
    float drop=(1.-smoothstep(.06,.105,length(q)))*step(.55,n);
    p+=q*drop*.08*fx_droplets;
  }
  vec4 bg=fx_blur>0.?around(backdrop,p,.025*fx_blur):sampleLayer(backdrop,p);
  float gradient=direction==2?clamp(radius*1.6,0.,1.):direction==1?uv.x:uv.y;
  float ga=gradient*fx_gradient;
  bg=over(vec4(gradientColor*ga,ga),bg);
  vec4 fg=sampleLayer(actor,p);
  if(fx_rim>0.){
    float edge=max(0.,around(actor,p,.009).a-fg.a)*fx_rim;
    bg=over(vec4(rimColor*edge,edge),bg);
  }
  vec4 result=over(fg,bg);
  vec3 c=result.rgb/max(result.a,.00001);
  if(fx_aberration>0.){
    vec2 d=centered*.015*fx_aberration;
    c.r=base(p+d).r/max(result.a,.00001);
    c.b=base(p-d).b/max(result.a,.00001);
  }
  if(fx_isolate>0.){
    vec3 hue=normalize(c-vec3(lum(c))+.00001);
    vec3 keep=normalize(isolateColor-vec3(lum(isolateColor))+.00001);
    c=mix(c,vec3(lum(c)),fx_isolate*(1.-smoothstep(.72,.96,dot(hue,keep))));
  }
  c=mix(vec3(lum(c)),c,1.+fx_saturation);
  c=(c-.5)*(1.+fx_contrast)+.5+fx_brightness;
  c+=fx_temperature*vec3(.23,.035,-.22);
  c+=lightColor*fx_bottomLight*uv.y*uv.y+vec3(fx_topLight*pow(1.-uv.y,2.));
  if(fx_bloom+fx_softLight>0.){
    vec4 glow=over(around(actor,p,.023),around(backdrop,p,.023));
    c+=max(glow.rgb-.52,vec3(0))*fx_bloom;
    c=mix(c,1.-(1.-c)*(1.-glow.rgb),fx_softLight*.55);
  }
  if(fx_tears>0.){
    float span=length((eyes.xy-eyes.zw)*aspect);
    if(span>.001 && span<1.5){
      for(int i=0;i<2;i++){
        vec2 d=(p-(i==0?eyes.xy:eyes.zw))*aspect/span;
        d.y-=.10;
        float streak=exp(-abs(d.x)*62.-abs(d.y-.18)*5.)*smoothstep(-.02,.03,d.y);
        float glint=exp(-dot(d,d)*105.);
        c+=vec3(.42,.78,1.)*fx_tears*fg.a*(streak+glint);
      }
    }
  }
  c*=1.-fx_vignette*smoothstep(.18,.81,radius);
  c+=fx_grain*(hash(gl_FragCoord.xy+floor(time*25.))-.5)*.28;
  c*=1.-fx_scanlines*.28*(.5+.5*cos(gl_FragCoord.y*2.094));
  c+=fx_dust*(step(.998,hash(floor(weather*200.)+floor(time*8.)))+.14*step(.994,hash(vec2(floor(uv.x*760.),floor(time*4.)))));
  c=mix(c,vec3(.83,.93,1.),fx_frost*smoothstep(.28,.84,radius)*frostNoise);
  float dots=length(fract(gl_FragCoord.xy/6.)-.5);
  c=mix(c,vec3(1.-smoothstep(lum(c)*.65,lum(c)*.65+.04,dots)),fx_halftone);
  c=mix(c,floor(c*5.+.5)/5.,fx_posterize);
  c+=vec3(1.,.35,.12)*fx_leak*pow(max(0.,1.-uv.x+.12*sin(time*.9+uv.y)),5.);
  c*=1.-fx_rays*smoothstep(.18,.55,radius)*step(.77,hash(vec2(floor(atan(centered.y,centered.x)*85.),floor(time*6.))));
  result.rgb=clamp(c,0.,1.)*result.a;
  float white=0.;
  if(fx_rain>0.)white+=fx_rain*.56*particles(weather,12.,.8,0);
  if(fx_snow>0.)white+=fx_snow*particles(weather,14.,.12,1);
  if(fx_stars>0.)white+=fx_stars*particles(weather,8.,0.,4);
  if(fx_bokeh>0.)white+=fx_bokeh*.65*particles(weather,4.,-.035,3);
  white=min(1.,white);
  result=over(vec4(white),result);
  if(fx_petals>0.){
    float a=fx_petals*particles(weather,9.,.09,2);
    result=over(vec4(vec3(1.,.66,.82)*a,a),result);
  }
  outColor=mix(base(uv),result,strength);
}`;

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);

/** Two reusable textures. Both inputs already use the output framing. */
export class ViewerEffectSurface {
  private readonly gl: WebGL2RenderingContext;
  private readonly program: WebGLProgram;
  private readonly textures: WebGLTexture[] = [];
  private readonly locations = new Map<string, WebGLUniformLocation | null>();
  private readonly amounts = new Float32Array(viewerEffectKeys.length);
  private background?: TexImageSource | null;

  constructor(readonly canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl2", {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
    });
    if (!gl) throw Error("WebGL 2 unavailable");
    this.gl = gl;
    this.program = gl.createProgram()!;
    for (const [kind, source] of [
      [gl.VERTEX_SHADER, vertex],
      [gl.FRAGMENT_SHADER, fragment],
    ] as const) {
      const shader = gl.createShader(kind)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
        throw Error(gl.getShaderInfoLog(shader) ?? "Shader compilation failed");
      gl.attachShader(this.program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(this.program);
    if (!gl.getProgramParameter(this.program, gl.LINK_STATUS))
      throw Error(gl.getProgramInfoLog(this.program) ?? "Shader link failed");
    gl.useProgram(this.program);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    for (const key of [
      "actor",
      "backdrop",
      "size",
      "time",
      "strength",
      "direction",
      "amount[0]",
      "eyes",
      "gradientColor",
      "lightColor",
      "rimColor",
      "isolateColor",
    ])
      this.locations.set(key, gl.getUniformLocation(this.program, key));
    for (let i = 0; i < 2; i++) {
      gl.activeTexture(gl.TEXTURE0 + i);
      const texture = gl.createTexture()!;
      this.textures.push(texture);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      for (const axis of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T])
        gl.texParameteri(gl.TEXTURE_2D, axis, gl.CLAMP_TO_EDGE);
      for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER])
        gl.texParameteri(gl.TEXTURE_2D, filter, gl.LINEAR);
      gl.uniform1i(this.locations.get(i ? "backdrop" : "actor")!, i);
    }
  }
  invalidateBackground() {
    this.background = undefined;
  }
  draw(
    model: TexImageSource,
    background: TexImageSource | null,
    settings: ViewerEffects,
    seconds: number,
    eyes?: number[],
  ) {
    const gl = this.gl,
      loc = (name: string) => this.locations.get(name)!;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.activeTexture(gl.TEXTURE0);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, model);
    if (background !== this.background) {
      gl.activeTexture(gl.TEXTURE1);
      if (background) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, background);
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      this.background = background;
    }
    gl.uniform2f(loc("size"), this.canvas.width, this.canvas.height);
    gl.uniform4fv(loc("eyes"), eyes ?? [-2, -2, -2, -2]);
    gl.uniform1f(loc("time"), settings.animated === false ? 0 : seconds);
    gl.uniform1f(loc("strength"), settings.strength ?? 1);
    gl.uniform1i(loc("direction"), settings.direction === "radial" ? 2 : settings.direction === "horizontal" ? 1 : 0);
    viewerEffectKeys.forEach((key, i) => (this.amounts[i] = settings[key] ?? 0));
    gl.uniform1fv(loc("amount[0]"), this.amounts);
    for (const [key, fallback] of [
      ["gradientColor", "#ffffff"],
      ["lightColor", "#d45297"],
      ["rimColor", "#63eeff"],
      ["isolateColor", "#ffc547"],
    ] as const)
      gl.uniform3fv(loc(key), rgb(settings[key] ?? fallback));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  dispose() {
    for (const texture of this.textures) this.gl.deleteTexture(texture);
    this.gl.deleteProgram(this.program);
    this.background = undefined;
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}
