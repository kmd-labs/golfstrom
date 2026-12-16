/*
 * Earth/atmosphere shaders adapted from Seismoscope-View (MIT), https://github.com/loopfreeltd/Seismoscope-View
 *
 * MIT License
 * Copyright (c) 2026 Seismoscope Contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
 * associated documentation files (the "Software"), to deal in the Software without restriction, including
 * without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the
 * following conditions: The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
 * KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
 * PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR
 * ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 *
 * Imagery: NASA Blue Marble Next Generation (NASA Earth Observatory), NASA Black Marble 2016
 * (NASA Earth Observatory / NOAA NGDC). Public domain.
 */
import {
  Component,
  ElementRef,
  ViewChild,
  ViewChildren,
  QueryList,
  AfterViewInit,
  OnDestroy,
  NgZone,
  inject,
  effect,
  untracked,
  signal
} from '@angular/core';
import { CommonModule } from '@angular/common';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import * as d3Geo from 'd3-geo';
import * as topojson from 'topojson-client';
import { GolfstromStateService } from '../../core/services/golfstrom-state.service';
import { GolfstromMathService } from '../../core/services/golfstrom-math.service';
import { SstDataService } from '../../core/services/sst-data.service';
import { BreakpointService } from '@kmd/design-system';
import { ThemeService } from '@kmd/design-system/services/theme.service';
import { PopupService } from '@kmd/design-system/ui/popup/popup.service';
import { TooltipService } from '@kmd/design-system/ui/tooltip/tooltip.service';
import { isAtMost, isMobileLandscape } from '@kmd/design-system/utils/breakpoints';
import { I18nService } from '../../core/i18n/i18n.service';
import { LATITUDE_PAIRS } from '../../core/constants/golfstrom-data';
import { LatitudePairPin } from '../../core/models/golfstrom.model';
import { AnalyticsService } from '../../core/services/analytics.service';

interface PinDisplay {
  data: LatitudePairPin;
  spriteA?: THREE.Sprite;
  spriteB?: THREE.Sprite;
  posA: THREE.Vector3;
  posB: THREE.Vector3;
  worldPos: THREE.Vector3;
  screenX: number;
  screenY: number;
  visible?: boolean;
  opacity?: number;
  lastVisible?: boolean;
}

@Component({
  selector: 'app-globe',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './globe.component.html',
  styleUrl: './globe.component.scss'
})
export class GlobeComponent implements AfterViewInit, OnDestroy {
  @ViewChild('canvasRef') canvasRef!: ElementRef<HTMLCanvasElement>;
  @ViewChildren('pinLabel') pinLabelRefs!: QueryList<ElementRef<HTMLDivElement>>;

  readonly state = inject(GolfstromStateService);
  readonly math = inject(GolfstromMathService);
  readonly sstData = inject(SstDataService);
  readonly theme = inject(ThemeService);
  readonly popup = inject(PopupService);
  readonly tooltip = inject(TooltipService);
  readonly i18n = inject(I18nService);
  readonly bp = inject(BreakpointService);
  readonly analytics = inject(AnalyticsService);
  private readonly ngZone = inject(NgZone);

  readonly Math = Math;

  private renderer!: THREE.WebGLRenderer;
  private scene!: THREE.Scene;
  private camera!: THREE.PerspectiveCamera;
  private controls!: OrbitControls;

  private globeMesh?: THREE.Mesh;
  private sstTex!: THREE.DataTexture;
  private texData!: Uint8Array;
  private readonly GW = 720;
  private readonly GH = 360;
  private readonly NG = 720 * 360;

  private landCanvas!: HTMLCanvasElement;
  private landTex!: THREE.CanvasTexture;
  private landMat?: THREE.MeshLambertMaterial;
  private earthMat?: THREE.ShaderMaterial;
  private innerAtmoMat?: THREE.ShaderMaterial;
  private outerAtmoMat?: THREE.ShaderMaterial;
  private sphereGeos: THREE.BufferGeometry[] = [];
  private earthTextures: THREE.Texture[] = [];
  private waterMaskTex?: THREE.CanvasTexture;
  private modeMix = 1;
  private readonly sunDir = new THREE.Vector3(0.68, 0.34, 0.65).normalize();
  // View-space direction of the night-mode rim crescent (Seismoscope-View)
  private readonly rimViewDir = new THREE.Vector3(0.55, 0.74, 0.36).normalize();
  private bokehMat?: THREE.PointsMaterial;
  private bokehGeo?: THREE.BufferGeometry;
  private loadedLandFeature: any = null;
  private landMask: Uint8Array | null = null;

  // Latitude comparison pins - pre-populated on declaration to prevent ExpressionChangedAfterItHasBeenCheckedError
  pins: PinDisplay[] = LATITUDE_PAIRS.map(data => {
    const posA = this.math.pos(data.lonA, data.lat, this.math.R * 1.025, new THREE.Vector3());
    const posB = this.math.pos(data.lonB, data.lat, this.math.R * 1.025, new THREE.Vector3());
    // Anchor the pair description above the westbound pin (North America) so it doesn't obscure ocean SST
    const westLon = Math.min(data.lonA, data.lonB);
    const labelPos = this.math.pos(westLon, data.lat, this.math.R * 1.03, new THREE.Vector3());
    return {
      data,
      posA,
      posB,
      worldPos: labelPos,
      screenX: -9999,
      screenY: -9999,
      visible: false,
      opacity: 0
    };
  });
  private pinGroup = new THREE.Group();

  // Entrance camera animation: graceful sweep & slight zoom into the North Atlantic
  private introAnimStart = 0;
  private readonly introAnimDuration = 1800;
  private isIntroAnimating = false;
  private readonly introStartPos = new THREE.Vector3();
  private readonly introTargetPos = new THREE.Vector3();

  // Inspect Point Marker & Raycasting
  private inspectPin?: THREE.Sprite;
  private inspectedPoint: { lon: number; lat: number; p: THREE.Vector3 } | null = null;
  private readonly raycaster = new THREE.Raycaster();
  private readonly mouseVec = new THREE.Vector2();
  private downXY: [number, number] | null = null;
  private hoverPin: LatitudePairPin | null = null;
  readonly hoverPair = signal<LatitudePairPin | null>(null);

  private lastTooltipSx = -999;
  private lastTooltipSy = -999;
  private lastTooltipFacing = -999;
  private lastTooltipMonth = -999;

  private animId: number | null = null;
  private lastTime = 0;
  private lastRecolorMonth = -999;
  private lastRecolorMode = '';
  private lastCamPos = new THREE.Vector3();
  private canvasWidth = 1;
  private canvasHeight = 1;
  private pinElements: HTMLElement[] = [];
  private lastLayoutMode: 'portrait' | 'landscape' | 'desktop' | null = null;
  private pinTexDefault?: THREE.CanvasTexture;
  private pinTexActive?: THREE.CanvasTexture;

  private readonly pv = new THREE.Vector3();
  private readonly toCam = new THREE.Vector3();

  constructor() {
    this.modeMix = this.state.globeLook() === 'night' ? 0 : 1;

    effect(() => {
      // Dynamically highlight active city pair and update pin opacities
      this.state.selectedPair();
      this.updatePinVisuals();
    });

    effect(() => {
      // Re-render SST texture once when dataset finishes loading
      if (this.sstData.isLoaded()) {
        untracked(() => {
          this.recolorSstTexture(this.state.month(), this.state.sstMode());
        });
      }
    });

    effect(() => {
      this.sstData.exactAirLoaded();
      if (this.inspectedPoint) {
        this.updateInspectTooltip(true);
      }
    });

    effect(() => {
      if (this.state.viewMode() === 'globe') {
        requestAnimationFrame(() => this.handleResize());
      } else {
        this.clearInspectedPoint();
      }
    });

    effect(() => {
      // Update WebGL scene colors, LUTs, and land/SST textures when theme mode changes
      this.theme.mode();
      this.math.refreshLutsFromTokens();
      if (this.scene) {
        this.scene.background = new THREE.Color(this.theme.getTokenColor('globe-bg', '#f5f7fb'));
      }
      if (this.bokehMat) {
        this.updateBokehTheme();
      }
      if (this.landCanvas) {
        this.drawLand(this.loadedLandFeature);
      }
      if (this.texData && this.sstTex) {
        untracked(() => {
          this.recolorSstTexture(this.state.month(), this.state.sstMode());
        });
      }
    });
  }

  ngAfterViewInit() {
    this.ngZone.runOutsideAngular(() => {
      this.initThree();
      this.initSstData();
      this.initLandOverlay();
      this.initPins();
      this.initInspectPin();
      window.addEventListener('resize', this.onResize);
      this.updatePinsDom();
      this.animate(0);

      this.sstData.loadData().then(() => {
        this.recolorSstTexture(this.state.month(), this.state.sstMode());
      });
    });
  }

  ngOnDestroy() {
    if (this.animId !== null) {
      cancelAnimationFrame(this.animId);
    }
    window.removeEventListener('resize', this.onResize);
    this.controls?.dispose();
    this.renderer?.dispose();
    this.sstTex?.dispose();
    this.landTex?.dispose();
    this.waterMaskTex?.dispose();
    this.earthTextures.forEach(t => t.dispose());
    this.sphereGeos.forEach(g => g.dispose());
    this.earthMat?.dispose();
    this.innerAtmoMat?.dispose();
    this.outerAtmoMat?.dispose();
    this.bokehGeo?.dispose();
    this.bokehMat?.map?.dispose();
    this.bokehMat?.dispose();
  }

  private readonly onResize = () => {
    this.handleResize();
  };

  private initThree() {
    const canvas = this.canvasRef.nativeElement;
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance'
    });
    this.canvasWidth = canvas.clientWidth;
    this.canvasHeight = canvas.clientHeight;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(this.canvasWidth, this.canvasHeight, false);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(this.theme.getTokenColor('globe-bg', '#f5f7fb'));

    this.camera = new THREE.PerspectiveCamera(
      40,
      this.canvasWidth / (this.canvasHeight || 1),
      0.1,
      800
    );

    const isLand = isMobileLandscape();
    const portrait = !isLand && (this.canvasWidth / (this.canvasHeight || 1) < 0.95 || isAtMost('mobile'));
    const initialDist = portrait ? 38 : isLand ? 26 : 33;
    this.lastLayoutMode = isLand ? 'landscape' : portrait ? 'portrait' : 'desktop';

    // Target position: centered on North Atlantic (lon -40°, lat 38°)
    this.math.pos(-40, 38, initialDist, this.introTargetPos);
    // Start position: slightly more west (lon -65°, lat 30°) and slightly zoomed out (1.18x distance)
    this.math.pos(-65, 30, initialDist * 1.18, this.introStartPos);

    this.camera.position.copy(this.introStartPos);
    this.isIntroAnimating = true;
    this.introAnimStart = performance.now();

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.14;
    this.controls.minDistance = 11.0;
    this.controls.maxDistance = 60.0;
    this.controls.enablePan = false;
    this.controls.target.set(0, 0, 0);
    this.updateOrbitRotateSpeed();
    this.controls.update();

    const hemiLight = new THREE.HemisphereLight(0xffffff, 0xdbe4f0, 1.3);
    this.scene.add(hemiLight);

    const dirLight = new THREE.DirectionalLight(0xffffff, 0.8);
    dirLight.position.set(5, 10, 8);
    this.scene.add(dirLight);

    this.updateSunDir();
    this.initGlowAndBokeh();
  }

  /**
   * Scales OrbitControls rotateSpeed with camera distance so dragging tracks
   * 1:1 with the globe surface under the pointer at all zoom levels.
   */
  private updateOrbitRotateSpeed() {
    if (!this.controls || !this.camera) return;
    const dist = this.camera.position.length();
    const halfFovRad = THREE.MathUtils.degToRad(this.camera.fov * 0.5);
    const speed = ((dist - this.math.R) * Math.tan(halfFovRad)) / (Math.PI * this.math.R);
    this.controls.rotateSpeed = Math.max(0.02, speed);
  }

  /**
   * Seismoscope-View inner (R*1.015) + outer (R*1.05, BackSide) atmosphere shells.
   * NormalBlending instead of additive so the rim stays visible on the light background.
   */
  private initGlowAndBokeh() {
    const R = this.math.R;
    const shared = () => ({
      uSunDir: { value: this.sunDir },
      uRimViewDir: { value: this.rimViewDir },
      uModeMix: { value: this.modeMix }
    });
    const vertexShader = `
      varying vec3 vNormalView;
      varying vec3 vViewDir;
      varying vec3 vWorldNormal;
      void main() {
        vNormalView = normalize(normalMatrix * normal);
        vWorldNormal = normalize(mat3(modelMatrix) * normal);
        vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        vViewDir = normalize(-mvPos.xyz);
        gl_Position = projectionMatrix * mvPos;
      }
    `;
    const head = `
      uniform vec3 uSunDir;
      uniform vec3 uRimViewDir;
      uniform float uModeMix;
      varying vec3 vNormalView;
      varying vec3 vViewDir;
      varying vec3 vWorldNormal;
    `;

    this.innerAtmoMat = new THREE.ShaderMaterial({
      uniforms: shared(),
      vertexShader,
      fragmentShader: `${head}
        void main() {
          float ndv = clamp(dot(normalize(vNormalView), normalize(vViewDir)), 0.0, 1.0);
          float sharpRim = pow(1.0 - ndv, 4.8);
          float softRim = pow(1.0 - ndv, 2.5);

          float nightCrescent = smoothstep(-0.35, 0.75, dot(normalize(vNormalView), normalize(uRimViewDir)));
          vec3 nightCol = mix(vec3(0.01, 0.48, 0.78), vec3(0.10, 0.94, 1.0), nightCrescent * 0.85 + sharpRim * 0.35);
          float nightAlpha = sharpRim * (0.44 + nightCrescent * 0.95) + softRim * nightCrescent * 0.16;

          float sunDot = dot(normalize(vWorldNormal), normalize(uSunDir));
          float dayWeight = smoothstep(-0.35, 0.48, sunDot);
          vec3 dayCol = mix(vec3(0.14, 0.42, 0.88), vec3(0.45, 0.78, 1.0), dayWeight);
          float dayAlpha = sharpRim * (0.10 + dayWeight * 0.80) + softRim * dayWeight * 0.18;

          vec3 col = mix(nightCol, dayCol, uModeMix);
          float alpha = mix(nightAlpha, dayAlpha, uModeMix);
          gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
      blending: THREE.NormalBlending,
      depthWrite: false
    });
    const innerGeo = new THREE.SphereGeometry(R * 1.015, 96, 72);
    const innerMesh = new THREE.Mesh(innerGeo, this.innerAtmoMat);
    innerMesh.renderOrder = 2;
    this.scene.add(innerMesh);

    this.outerAtmoMat = new THREE.ShaderMaterial({
      uniforms: shared(),
      vertexShader,
      fragmentShader: `${head}
        void main() {
          float ndv = clamp(dot(-normalize(vNormalView), normalize(vViewDir)), 0.0, 1.0);
          float glow = pow(clamp(0.68 - ndv, 0.0, 1.0), 3.8);

          float nightCrescent = smoothstep(-0.45, 0.72, dot(normalize(vNormalView), normalize(uRimViewDir)));
          vec3 nightCol = mix(vec3(0.02, 0.38, 0.72), vec3(0.0, 0.9, 1.0), nightCrescent);
          float nightAlpha = glow * (0.34 + nightCrescent * 0.85);

          float sunDot = dot(normalize(vWorldNormal), normalize(uSunDir));
          float dayWeight = smoothstep(-0.4, 0.55, sunDot);
          vec3 dayCol = mix(vec3(0.08, 0.28, 0.72), vec3(0.32, 0.72, 1.0), dayWeight);
          float dayAlpha = glow * (0.14 + dayWeight * 0.85);

          vec3 col = mix(nightCol, dayCol, uModeMix);
          float alpha = mix(nightAlpha, dayAlpha, uModeMix);
          gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
      blending: THREE.NormalBlending,
      side: THREE.BackSide,
      depthWrite: false
    });
    const outerGeo = new THREE.SphereGeometry(R * 1.05, 96, 72);
    const outerMesh = new THREE.Mesh(outerGeo, this.outerAtmoMat);
    outerMesh.renderOrder = 2;
    this.scene.add(outerMesh);
    this.sphereGeos.push(innerGeo, outerGeo);

    this.initBokeh();
  }

  /**
   * Soft bokeh background discs drifting in world space (matching el-nino).
   * Sit beyond controls.maxDistance (100) so they drift past smoothly and never clip the camera or globe.
   */
  private initBokeh() {
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    const ctx = c.getContext('2d')!;
    const g = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(0.35, 'rgba(255,255,255,0.7)');
    g.addColorStop(0.7, 'rgba(255,255,255,0.22)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;

    const count = 220;
    this.bokehGeo = new THREE.BufferGeometry();
    const pos = new Float32Array(count * 3);
    const col = new Float32Array(count * 3);
    const v = new THREE.Vector3();

    for (let i = 0; i < count; i++) {
      v.randomDirection().multiplyScalar(125 + Math.random() * 180);
      pos[i * 3] = v.x;
      pos[i * 3 + 1] = v.y;
      pos[i * 3 + 2] = v.z;
    }

    this.bokehGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    this.bokehGeo.setAttribute('color', new THREE.BufferAttribute(col, 3));

    this.bokehMat = new THREE.PointsMaterial({
      map: tex,
      size: 58,
      sizeAttenuation: true,
      color: '#ffffff',
      vertexColors: true,
      transparent: true,
      opacity: 0.32,
      depthWrite: false
    });
    this.updateBokehTheme();
    const points = new THREE.Points(this.bokehGeo, this.bokehMat);
    this.scene.add(points);
  }

  private updateBokehTheme() {
    if (!this.bokehGeo || !this.bokehMat) return;
    const dark = this.theme.isDark();
    const colors = dark
      ? ['#1d4ed8', '#0e7490', '#3730a3', '#9a3412'].map(hex => new THREE.Color(hex))
      : ['primary-200', 'info-200', 'primary-100', 'warning-100'].map((t, i) =>
          new THREE.Color(this.theme.getTokenColor(t, ['#bfdbfe', '#bae6fd', '#dbeafe', '#fed7aa'][i]))
        );

    const colAttr = this.bokehGeo.getAttribute('color') as THREE.BufferAttribute;
    const arr = colAttr.array as Float32Array;
    for (let i = 0; i < colAttr.count; i++) {
      const c = colors[i % colors.length];
      arr[i * 3] = c.r;
      arr[i * 3 + 1] = c.g;
      arr[i * 3 + 2] = c.b;
    }
    colAttr.needsUpdate = true;
    this.bokehMat.opacity = dark ? 0.26 : 0.32;
  }

  private initSstData() {
    this.texData = new Uint8Array(this.NG * 4);
    this.sstTex = new THREE.DataTexture(this.texData, this.GW, this.GH, THREE.RGBAFormat);
    this.sstTex.colorSpace = THREE.SRGBColorSpace;
    this.sstTex.magFilter = THREE.LinearFilter;
    this.sstTex.minFilter = THREE.LinearFilter;
    this.sstTex.wrapS = THREE.RepeatWrapping;

    this.recolorSstTexture(this.state.month(), this.state.sstMode());

    const solid = (r: number, g: number, b: number) => {
      const t = new THREE.DataTexture(new Uint8Array([r, g, b, 255]), 1, 1, THREE.RGBAFormat);
      t.needsUpdate = true;
      this.earthTextures.push(t);
      return t;
    };
    // Placeholders until the NASA maps load: pale ground, no city lights, flat normals, no water
    const placeholderDay = solid(150, 170, 190);
    placeholderDay.colorSpace = THREE.SRGBColorSpace;
    const placeholderNight = solid(0, 0, 0);
    const flatNormal = solid(128, 128, 255);

    this.earthMat = new THREE.ShaderMaterial({
      uniforms: {
        uDayMap: { value: placeholderDay },
        uNightMap: { value: placeholderNight },
        uNormalMap: { value: flatNormal },
        uWaterMask: { value: placeholderNight },
        uSstMap: { value: this.sstTex },
        uSstOpacity: { value: 0.75 },
        uSunDir: { value: this.sunDir },
        uRimViewDir: { value: this.rimViewDir },
        uModeMix: { value: this.modeMix },
        uHasNormalMap: { value: 0.0 }
      },
      vertexShader: `
        varying vec2 vUv;
        varying vec3 vWorldNormal;
        varying vec3 vWorldPos;
        varying vec3 vViewNormal;
        varying vec3 vViewDir;
        void main() {
          vUv = uv;
          vec4 worldPos = modelMatrix * vec4(position, 1.0);
          vWorldPos = worldPos.xyz;
          vWorldNormal = normalize(mat3(modelMatrix) * normal);
          vViewNormal = normalize(normalMatrix * normal);
          vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
          vViewDir = normalize(-mvPos.xyz);
          gl_Position = projectionMatrix * mvPos;
        }
      `,
      fragmentShader: `
        uniform sampler2D uDayMap;
        uniform sampler2D uNightMap;
        uniform sampler2D uNormalMap;
        uniform sampler2D uWaterMask;
        uniform sampler2D uSstMap;
        uniform float uSstOpacity;
        uniform vec3 uSunDir;
        uniform vec3 uRimViewDir;
        uniform float uModeMix;
        uniform float uHasNormalMap;

        varying vec2 vUv;
        varying vec3 vWorldNormal;
        varying vec3 vWorldPos;
        varying vec3 vViewNormal;
        varying vec3 vViewDir;

        // Tangent-space normal map (x = east, y = north), derived from the app elevation grid
        vec3 computePerturbedNormal(vec3 N, vec2 uv) {
          if (uHasNormalMap < 0.5) return N;
          vec3 mapN = texture2D(uNormalMap, uv).xyz * 2.0 - 1.0;
          vec3 T = normalize(cross(vec3(0.0, 1.0, 0.0), N));
          vec3 B = cross(N, T);
          return normalize(T * mapN.x + B * mapN.y + N * mapN.z);
        }

        // 5-tap blur of the SST grid (720x360) to hide cell edges
        vec3 sampleSst(vec2 uv) {
          vec2 texel = vec2(1.0 / ${this.GW.toFixed(1)}, 1.0 / ${this.GH.toFixed(1)});
          return texture2D(uSstMap, uv).rgb * 0.4
            + texture2D(uSstMap, uv + vec2(texel.x, 0.0)).rgb * 0.15
            + texture2D(uSstMap, uv - vec2(texel.x, 0.0)).rgb * 0.15
            + texture2D(uSstMap, uv + vec2(0.0, texel.y)).rgb * 0.15
            + texture2D(uSstMap, uv - vec2(0.0, texel.y)).rgb * 0.15;
        }

        void main() {
          vec3 N = normalize(vWorldNormal);
          vec3 perturbedN = computePerturbedNormal(N, vUv);
          vec3 V = normalize(cameraPosition - vWorldPos);
          vec3 sunDir = normalize(uSunDir);

          vec3 dayTex = texture2D(uDayMap, vUv, -0.5).rgb;
          vec3 nightTex = texture2D(uNightMap, vUv, -0.5).rgb;
          float waterMask = texture2D(uWaterMask, vUv).r;
          vec3 sst = sampleSst(vUv);
          float sstMix = waterMask * uSstOpacity;
          // SST replaces the ocean albedo; shading below is shared with the base map
          vec3 dayAlbedo = mix(dayTex, sst, sstMix);

          // MODE A (uModeMix = 0): Black Marble night orbital Earth
          float viewNdv = clamp(dot(normalize(vViewNormal), normalize(vViewDir)), 0.0, 1.0);
          float nightCrescent = smoothstep(-0.35, 0.85, dot(normalize(vViewNormal), normalize(uRimViewDir)));
          float nightRimLight = pow(1.0 - viewNdv, 2.2) * (0.25 + nightCrescent * 0.95);

          vec3 deepOcean = vec3(0.006, 0.032, 0.115) + vec3(0.012, 0.062, 0.165) * (0.32 + nightCrescent * 0.68);
          vec3 deepLand = vec3(0.012, 0.044, 0.13) + dayTex * vec3(0.09, 0.15, 0.29);
          vec3 nightBase = mix(deepLand, deepOcean, waterMask);
          float nightRelief = 0.76 + 0.36 * clamp(dot(perturbedN, normalize(vec3(0.55, 0.72, 0.42))), 0.0, 1.0);
          nightBase *= nightRelief;
          nightBase += vec3(0.04, 0.24, 0.54) * nightRimLight * (0.45 + waterMask * 0.35);

          float cityLuma = dot(nightTex, vec3(0.3, 0.59, 0.11));
          vec3 boostedLights = pow(max(nightTex, vec3(0.0)), vec3(0.86)) * 1.58;
          boostedLights += vec3(1.0, 0.9, 0.68) * smoothstep(0.4, 0.92, cityLuma) * 0.65;
          float cityMask = smoothstep(0.028, 0.12, cityLuma) * (1.0 - waterMask * 0.85);
          vec3 nightFinal = nightBase + boostedLights * cityMask;
          vec3 nightSst = sst * (0.30 + 0.50 * nightCrescent) * nightRelief + vec3(0.04, 0.24, 0.54) * nightRimLight * 0.5;
          nightFinal = mix(nightFinal, nightSst, sstMix);

          // MODE B (uModeMix = 1): real day-night terminator
          float sunDotGeom = dot(N, sunDir);
          float diffuse = max(dot(perturbedN, sunDir), 0.0);
          float dayFactor = smoothstep(-0.14, 0.18, sunDotGeom);

          vec3 sunlitSurface = dayAlbedo * (0.14 + diffuse * 1.15);

          vec3 H = normalize(sunDir + V);
          float specAngle = max(dot(perturbedN, H), 0.0);
          float oceanSpec = pow(specAngle, 52.0) * waterMask * smoothstep(0.0, 0.25, sunDotGeom);
          sunlitSurface += vec3(0.94, 0.97, 1.0) * oceanSpec * 0.30;

          float limbFactor = pow(1.0 - viewNdv, 3.2) * dayFactor;
          sunlitSurface = mix(sunlitSurface, vec3(0.28, 0.60, 0.98), limbFactor * 0.38);

          float terminatorBand = exp(-pow((sunDotGeom + 0.02) / 0.10, 2.0));
          float dayLuma = dot(dayAlbedo, vec3(0.299, 0.587, 0.114));
          vec3 twilightTint = vec3(0.96, 0.42, 0.16) * terminatorBand * 0.18 * (0.6 + dayLuma * 0.6);

          vec3 darkHemisphere = dayAlbedo * vec3(0.03, 0.055, 0.12) + boostedLights * cityMask * 1.2;
          vec3 dayNightFinal = mix(darkHemisphere, sunlitSurface, dayFactor) + twilightTint;

          gl_FragColor = vec4(mix(nightFinal, dayNightFinal, uModeMix), 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `
    });

    const earthGeo = new THREE.SphereGeometry(this.math.R, 128, 64);
    this.sphereGeos.push(earthGeo);
    this.globeMesh = new THREE.Mesh(earthGeo, this.earthMat);
    this.scene.add(this.globeMesh);
    this.loadEarthTextures();
  }

  /** NASA Blue Marble NG / Black Marble WebP maps; 4K tier only on desktop GPUs, 2K otherwise. */
  private loadEarthTextures() {
    const hd = !isAtMost('mobile') && this.renderer.capabilities.maxTextureSize >= 8192;
    const size = hd ? '4k' : '2k';
    const loader = new THREE.TextureLoader();
    const maxAniso = this.renderer.capabilities.getMaxAnisotropy();
    const load = (name: string, uniform: string, color: boolean) => {
      loader.load(
        `assets/textures/earth/${name}.webp`,
        tex => {
          tex.colorSpace = color ? THREE.SRGBColorSpace : THREE.NoColorSpace;
          tex.anisotropy = maxAniso;
          tex.generateMipmaps = true;
          tex.minFilter = THREE.LinearMipmapLinearFilter;
          tex.magFilter = THREE.LinearFilter;
          tex.wrapS = THREE.RepeatWrapping;
          tex.needsUpdate = true;
          this.earthTextures.push(tex);
          if (!this.earthMat) return;
          this.earthMat.uniforms[uniform].value = tex;
          if (uniform === 'uNormalMap') this.earthMat.uniforms['uHasNormalMap'].value = 1.0;
        },
        undefined,
        () => console.warn('Could not load earth texture:', name)
      );
    };
    load(`day-${size}`, 'uDayMap', true);
    load(`night-${size}`, 'uNightMap', true);
    load('normal-2k', 'uNormalMap', false);
  }

  /** White = ocean, black = land, from the same topojson/projection as the land overlay. */
  private buildWaterMask(land: any) {
    const c = document.createElement('canvas');
    c.width = 2048;
    c.height = 1024;
    const ctx = c.getContext('2d');
    if (!ctx || !this.earthMat) return;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    const proj = d3Geo.geoEquirectangular().scale(c.width / (2 * Math.PI)).translate([c.width / 2, c.height / 2]);
    ctx.beginPath();
    d3Geo.geoPath(proj, ctx)(land);
    ctx.fillStyle = '#000';
    ctx.fill();
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.NoColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
    this.waterMaskTex = tex;
    this.earthMat.uniforms['uWaterMask'].value = tex;
  }

  /** Subsolar point from the current UTC date/time (equation of time ignored, <= ~4 deg lon). */
  private updateSunDir() {
    const now = new Date();
    const doy = (Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - Date.UTC(now.getUTCFullYear(), 0, 0)) / 864e5;
    const decl = -23.44 * Math.cos((2 * Math.PI * (doy + 10)) / 365);
    const hours = now.getUTCHours() + now.getUTCMinutes() / 60 + now.getUTCSeconds() / 3600;
    this.math.pos(-(hours - 12) * 15, decl, 1, this.sunDir);
  }

  private clamp255(v: number): number {
    return v < 0 ? 0 : v > 255 ? 255 : v;
  }

  /**
   * Fast, optimized texture recolor using precomputed lookup tables.
   * Runs in ~3ms without freezing frame rate during animation.
   */
  private recolorSstTexture(month: number, mode: 'sst' | 'anomaly') {
    if (!this.texData) return;
    const bin = this.sstData.sstBin;

    // While real dataset is loading, don't re-evaluate analytical fallback on every frame
    if (!bin && this.lastRecolorMonth !== -999 && this.lastRecolorMode === mode) {
      return;
    }

    this.lastRecolorMonth = month;
    this.lastRecolorMode = mode;

    const { lut, lo, hi } = mode === 'sst' ? this.math.lutSst : this.math.lutAnom;
    const sc = 255 / (hi - lo);
    const pair = this.sstData.getKeyframePair(month);

    if (bin && pair) {
      const offsetA = pair.indexA * this.NG;
      const offsetB = pair.indexB * this.NG;
      const t = pair.t;

      const curAir = this.sstData.getInterpolatedAir(pair);
      const isAnomaly = mode === 'anomaly';
      const curZm = isAnomaly ? this.sstData.getInterpolatedZm(pair) : null;
      const tex = this.texData;

      // In Thermal Anomaly mode, land displays clean neutral styling (matching design system globe-no-data)
      const landR = 226;
      const landG = 232;
      const landB = 240;

      const rowR0 = this.sstData.rowR0;
      const rowR1 = this.sstData.rowR1;
      const rowTr = this.sstData.rowTr;

      const colC0 = this.sstData.colC0;
      const colC1 = this.sstData.colC1;
      const colTc = this.sstData.colTc;

      const GW = this.GW;
      const GH = this.GH;

      if (curAir) {
        for (let y = 0; y < GH; y++) {
          const rowOff = y * GW;
          const zm = curZm ? curZm[y] : 0;
          const r0Off = rowR0[y] * 36;
          const r1Off = rowR1[y] * 36;
          const tr = rowTr[y];

          for (let x = 0; x < GW; x++) {
            const i = rowOff + x;
            const va = bin[offsetA + i];
            const vb = bin[offsetB + i];
            const o = i * 4;

            if (va !== 255 && vb !== 255) {
              // Ocean SST
              const vByte = va + (vb - va) * t;
              const sst = vByte * 0.2 - 5.0;
              const val = isAnomaly ? sst - zm : sst;

              let k = ((val - lo) * sc + 0.5) | 0;
              if (k < 0) k = 0; else if (k > 255) k = 255;
              k *= 3;
              tex[o] = lut[k];
              tex[o + 1] = lut[k + 1];
              tex[o + 2] = lut[k + 2];
              tex[o + 3] = 255;
            } else if (isAnomaly) {
              // Land in Thermal Anomaly mode: clean neutral ground so relief overlays cleanly
              tex[o] = landR;
              tex[o + 1] = landG;
              tex[o + 2] = landB;
              tex[o + 3] = 255;
            } else {
              // Land Surface Temperature (ERA5 reanalysis) in Absolute SST mode
              const c0 = colC0[x];
              const c1 = colC1[x];
              const tc = colTc[x];

              const a0 = curAir[r0Off + c0];
              const a1 = curAir[r0Off + c1];
              const b0 = curAir[r1Off + c0];
              const b1 = curAir[r1Off + c1];

              const top = a0 + (a1 - a0) * tc;
              const bot = b0 + (b1 - b0) * tc;
              const airTemp = top + (bot - top) * tr;

              let k = ((airTemp - lo) * sc + 0.5) | 0;
              if (k < 0) k = 0; else if (k > 255) k = 255;
              k *= 3;
              tex[o] = lut[k];
              tex[o + 1] = lut[k + 1];
              tex[o + 2] = lut[k + 2];
              tex[o + 3] = 255;
            }
          }
        }
      } else {
        for (let y = 0; y < GH; y++) {
          const rowOff = y * GW;
          const zm = curZm ? curZm[y] : 0;
          for (let x = 0; x < GW; x++) {
            const i = rowOff + x;
            const va = bin[offsetA + i];
            const vb = bin[offsetB + i];
            const o = i * 4;
            if (va !== 255 && vb !== 255) {
              const vByte = va + (vb - va) * t;
              const sst = vByte * 0.2 - 5.0;
              const val = isAnomaly ? sst - zm : sst;
              let k = ((val - lo) * sc + 0.5) | 0;
              if (k < 0) k = 0; else if (k > 255) k = 255;
              k *= 3;
              tex[o] = lut[k];
              tex[o + 1] = lut[k + 1];
              tex[o + 2] = lut[k + 2];
            } else {
              tex[o] = landR;
              tex[o + 1] = landG;
              tex[o + 2] = landB;
            }
            tex[o + 3] = 255;
          }
        }
      }
    } else {
      // Analytical fallback
      const isAnomaly = mode === 'anomaly';
      for (let y = 0; y < this.GH; y++) {
        const lat = 90 - (y + 0.5) * (180 / this.GH);
        const rowOff = y * this.GW;
        for (let x = 0; x < this.GW; x++) {
          const lon = (x + 0.5) * (360 / this.GW) - 180;
          const o = (rowOff + x) * 4;
          const isLand = this.isLand(lon, lat);

          if (isLand && isAnomaly) {
            this.texData[o] = 226;
            this.texData[o + 1] = 232;
            this.texData[o + 2] = 240;
          } else {
            const val = mode === 'sst'
              ? this.math.getSst(lon, lat, month)
              : this.math.getAnomaly(lon, lat, month);

            let k = ((val - lo) * sc + 0.5) | 0;
            if (k < 0) k = 0; else if (k > 255) k = 255;
            k *= 3;
            this.texData[o] = lut[k];
            this.texData[o + 1] = lut[k + 1];
            this.texData[o + 2] = lut[k + 2];
          }
          this.texData[o + 3] = 255;
        }
      }
    }

    this.sstTex.needsUpdate = true;
  }

  private initLandOverlay() {
    this.landCanvas = document.createElement('canvas');
    this.landCanvas.width = 2048;
    this.landCanvas.height = 1024;

    this.landTex = new THREE.CanvasTexture(this.landCanvas);
    this.landTex.colorSpace = THREE.SRGBColorSpace;
    this.landTex.anisotropy = this.renderer.capabilities.getMaxAnisotropy();

    this.landMat = new THREE.MeshLambertMaterial({
      map: this.landTex,
      transparent: true,
      depthWrite: false
    });

    const landMesh = new THREE.Mesh(
      new THREE.SphereGeometry(this.math.R * 1.003, 192, 96),
      this.landMat
    );
    this.scene.add(landMesh);

    this.drawLand(null);
    this.loadLandAndRelief();
  }

  private async loadLandAndRelief() {
    try {
      let resp = await fetch('assets/data/land-50m.json');
      if (!resp.ok) {
        resp = await fetch('https://cdn.jsdelivr.net/npm/world-atlas@2/land-50m.json');
      }
      const topology = await resp.json();
      const landFeature = topojson.feature(topology, topology.objects.land as any);
      this.loadedLandFeature = landFeature;
      this.buildLandMask(landFeature);
      this.buildWaterMask(landFeature);
      this.drawLand(landFeature);

      this.ngZone.run(() => {
        this.state.mapLoaded.set(true);
      });

      this.loadElevation();
    } catch (err) {
      console.warn('Could not load land data:', err);
    }
  }

  private buildLandMask(land: any) {
    const mc = document.createElement('canvas');
    mc.width = 360;
    mc.height = 180;
    const mctx = mc.getContext('2d', { willReadFrequently: true });
    if (!mctx) return;
    const proj = d3Geo.geoEquirectangular().scale(360 / (2 * Math.PI)).translate([180, 90]);
    mctx.beginPath();
    d3Geo.geoPath(proj, mctx)(land);
    mctx.fillStyle = '#000';
    mctx.fill();
    const px = mctx.getImageData(0, 0, 360, 180).data;
    const mask = new Uint8Array(360 * 180);
    for (let i = 0; i < mask.length; i++) mask[i] = px[i * 4 + 3] > 64 ? 1 : 0;
    this.landMask = mask;
  }

  isLand(lon: number, lat: number): boolean {
    if (this.landMask) {
      const c = Math.floor(((((lon + 180) % 360) + 360) % 360));
      const r = this.math.clamp(Math.floor(90 - lat), 0, 179);
      return this.landMask[r * 360 + c] === 1;
    }
    return false;
  }

  isLandPrecise(lon: number, lat: number): boolean {
    if (this.loadedLandFeature) {
      try {
        return d3Geo.geoContains(this.loadedLandFeature, [lon, lat]);
      } catch {
        // fallback
      }
    }
    return this.isLand(lon, lat);
  }

  private loadElevation() {
    new THREE.TextureLoader().load('assets/data/elevation-1k.png', tex => {
      if (!this.landMat) return;
      tex.colorSpace = THREE.NoColorSpace;
      this.landMat.displacementMap = tex;
      this.landMat.displacementScale = this.math.R * (9000 / 6371000) * 8;
      this.landMat.needsUpdate = true;
    });
  }

  private drawLand(land: any) {
    const ctx = this.landCanvas.getContext('2d');
    if (!ctx) return;
    const Wc = this.landCanvas.width;
    const Hc = this.landCanvas.height;

    ctx.clearRect(0, 0, Wc, Hc);
    const proj = d3Geo
      .geoEquirectangular()
      .scale(Wc / (2 * Math.PI))
      .translate([Wc / 2, Hc / 2])
      .precision(0.2);
    const path = d3Geo.geoPath(proj, ctx);

    // Graticules
    ctx.beginPath();
    path(d3Geo.geoGraticule().step([30, 30])());
    ctx.strokeStyle = this.theme.getTokenColor('globe-graticule', 'rgba(15, 23, 42, 0.08)');
    ctx.lineWidth = 1;
    ctx.stroke();

    if (land) {
      // Thin coastline hairline over the photographic terrain
      ctx.beginPath();
      path(land);
      ctx.strokeStyle = this.theme.getTokenColor('globe-land-stroke', 'rgba(15, 23, 42, 0.35)');
      ctx.lineWidth = 1.3;
      ctx.stroke();
    }

    this.landTex.needsUpdate = true;
  }

  private initPins() {
    this.scene.add(this.pinGroup);

    // Inactive pair texture (warm orange accent)
    const pinCanvasD = document.createElement('canvas');
    pinCanvasD.width = pinCanvasD.height = 128;
    const pcD = pinCanvasD.getContext('2d')!;
    pcD.translate(64, 64);
    pcD.strokeStyle = 'rgba(211, 116, 0, 0.4)';
    pcD.lineWidth = 10;
    pcD.beginPath();
    pcD.arc(0, 0, 52, 0, Math.PI * 2);
    pcD.stroke();
    pcD.fillStyle = '#d37400';
    pcD.beginPath();
    pcD.arc(0, 0, 36, 0, Math.PI * 2);
    pcD.fill();
    pcD.fillStyle = '#ffffff';
    pcD.beginPath();
    pcD.arc(0, 0, 16, 0, Math.PI * 2);
    pcD.fill();
    this.pinTexDefault = new THREE.CanvasTexture(pinCanvasD);

    // Active selected pair texture (bold royal blue)
    const pinCanvasA = document.createElement('canvas');
    pinCanvasA.width = pinCanvasA.height = 128;
    const pcA = pinCanvasA.getContext('2d')!;
    pcA.translate(64, 64);
    pcA.strokeStyle = 'rgba(37, 99, 235, 0.45)';
    pcA.lineWidth = 12;
    pcA.beginPath();
    pcA.arc(0, 0, 54, 0, Math.PI * 2);
    pcA.stroke();
    pcA.fillStyle = '#2563eb';
    pcA.beginPath();
    pcA.arc(0, 0, 38, 0, Math.PI * 2);
    pcA.fill();
    pcA.fillStyle = '#ffffff';
    pcA.beginPath();
    pcA.arc(0, 0, 18, 0, Math.PI * 2);
    pcA.fill();
    pcA.fillStyle = '#1d4ed8';
    pcA.beginPath();
    pcA.arc(0, 0, 8, 0, Math.PI * 2);
    pcA.fill();
    this.pinTexActive = new THREE.CanvasTexture(pinCanvasA);

    const activeId = this.state.selectedPair().id;
    const isMobile = this.bp.mobile();

    for (const p of this.pins) {
      const data = p.data;
      const isActive = data.id === activeId;
      const tex = isActive ? this.pinTexActive! : this.pinTexDefault!;
      const baseScale = isMobile ? 1.4 : 0.8;
      const scale = isActive ? baseScale * 1.3 : baseScale;

      const spA = new THREE.Sprite(
        new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true, opacity: 1.0 })
      );
      spA.scale.set(scale, scale, 1);
      spA.position.copy(p.posA);
      this.pinGroup.add(spA);
      p.spriteA = spA;

      const spB = new THREE.Sprite(
        new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true, opacity: 1.0 })
      );
      spB.scale.set(scale, scale, 1);
      spB.position.copy(p.posB);
      this.pinGroup.add(spB);
      p.spriteB = spB;
    }
    this.updatePinScales();
  }

  private initInspectPin() {
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    const ctx = c.getContext('2d')!;
    ctx.translate(64, 64);
    ctx.strokeStyle = 'rgba(211, 116, 0, 0.45)';
    ctx.lineWidth = 10;
    ctx.beginPath();
    ctx.arc(0, 0, 52, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.9)';
    ctx.lineWidth = 12;
    ctx.beginPath();
    ctx.arc(0, 0, 40, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = '#d37400';
    ctx.lineWidth = 8;
    ctx.beginPath();
    ctx.arc(0, 0, 40, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(0, 0, 22, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#d37400';
    ctx.beginPath();
    ctx.arc(0, 0, 11, 0, Math.PI * 2);
    ctx.fill();

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    this.inspectPin = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: tex,
        transparent: true,
        depthTest: false,
        depthWrite: false
      })
    );
    this.inspectPin.renderOrder = 20;
    this.inspectPin.scale.setScalar(0.48);
    this.inspectPin.visible = false;
    this.scene.add(this.inspectPin);
  }

  setInspectedPoint(lon: number, lat: number) {
    const p = this.math.pos(lon, lat, this.math.R * 1.014, new THREE.Vector3());
    if (this.inspectPin) {
      this.inspectPin.position.copy(p);
      this.inspectPin.visible = true;
      if (this.camera) {
        const distInspect = this.camera.position.distanceTo(p);
        this.inspectPin.scale.setScalar((0.48 / 33.0) * distInspect);
      }
    }
    this.inspectedPoint = { lon, lat, p };
    this.sstData.fetchExactPointAirSeries(lon, lat);
    this.updateInspectTooltip(true);
  }

  clearInspectedPoint() {
    if (this.inspectPin) {
      this.inspectPin.visible = false;
    }
    this.inspectedPoint = null;
    this.ngZone.run(() => {
      this.tooltip.hide();
    });
  }

  private updateInspectTooltip(force = false) {
    const pt = this.inspectedPoint;
    if (!pt) return;
    const facing = this.facingOf(pt.p);
    if (facing < 0.08) {
      if (this.inspectPin) this.inspectPin.visible = false;
      if (this.tooltip.visible()) {
        this.ngZone.run(() => this.tooltip.hide());
      }
      return;
    }
    if (this.inspectPin) this.inspectPin.visible = true;

    const [sx, sy] = this.screenOf(pt.p);
    const month = this.state.month();

    const dx = Math.abs(sx - this.lastTooltipSx);
    const dy = Math.abs(sy - this.lastTooltipSy);
    const dm = Math.abs(month - this.lastTooltipMonth);

    if (!force && dx < 0.8 && dy < 0.8 && dm < 0.05 && this.tooltip.visible()) {
      return;
    }

    this.lastTooltipSx = sx;
    this.lastTooltipSy = sy;
    this.lastTooltipFacing = facing;
    this.lastTooltipMonth = month;

    const t = this.i18n.t();
    const isLand = this.isLandPrecise(pt.lon, pt.lat);

    const waterTemp = !isLand ? this.sstData.sampleRealSst(pt.lon, pt.lat, month) : null;
    const airTemp = this.sstData.sampleRealAir(pt.lon, pt.lat, month);

    const isMobile = this.bp.mobile();
    const coordsStr = isMobile ? '' : t.inspectCoords(pt.lat, pt.lon);
    const waterStr = waterTemp !== null ? this.i18n.formatTemp(waterTemp, 'temp', true) : t.inspectNoWater;
    const airStr = airTemp !== null ? this.i18n.formatTemp(airTemp, 'temp', true) : '–';

    const isAnomaly = this.state.sstMode() === 'anomaly';
    const anomVal = (!isLand && waterTemp !== null) ? waterTemp - this.sstData.getZonalMeanAtLat(pt.lat, month) : null;
    const anomStr = anomVal !== null ? this.i18n.formatTemp(anomVal, 'delta', true) : '';

    const anomRow = (!isLand && isAnomaly && anomVal !== null)
      ? `
        <div class="globe-tooltip-col__row">
          <div class="globe-tooltip-col__label-group">
            <span class="globe-tooltip-col__icon globe-tooltip-col__icon--water">★</span>
            <span class="globe-tooltip-col__label">${t.anomLegendTitle}</span>
          </div>
          <span class="globe-tooltip-col__val">${anomStr}</span>
        </div>
      `
      : '';

    const waterRow = !isLand
      ? `
        <div class="globe-tooltip-col__row">
          <div class="globe-tooltip-col__label-group">
            <span class="globe-tooltip-col__icon globe-tooltip-col__icon--water">●</span>
            <span class="globe-tooltip-col__label">${t.inspectWater}</span>
          </div>
          <span class="globe-tooltip-col__val">${waterStr}</span>
        </div>
      `
      : '';

    const html = `
      <div class="globe-tooltip-col">
        <div class="globe-tooltip-col__header">
          ${coordsStr ? `<span class="globe-tooltip-col__coords">${coordsStr}</span>` : ''}
          <span class="globe-tooltip-col__badge">${isLand ? t.inspectLand : t.inspectOcean}</span>
        </div>
        <div class="globe-tooltip-col__divider"></div>
        <div class="globe-tooltip-col__rows">
          ${anomRow}
          ${waterRow}
          <div class="globe-tooltip-col__row">
            <div class="globe-tooltip-col__label-group">
              <span class="globe-tooltip-col__icon globe-tooltip-col__icon--air">●</span>
              <span class="globe-tooltip-col__label">${t.inspectAir}</span>
            </div>
            <span class="globe-tooltip-col__val">${airStr}</span>
          </div>
        </div>
      </div>
    `.trim();

    const textFallback = isLand
      ? `${t.inspectAir}: ${airStr}${coordsStr ? ` · ${coordsStr}` : ''}`
      : `${t.inspectWater}: ${waterStr} · ${t.inspectAir}: ${airStr}${coordsStr ? ` · ${coordsStr}` : ''}`;

    this.ngZone.run(() => {
      this.tooltip.show(textFallback, sx, sy, 'top', 0, {
        html,
        noWrap: true,
        interactive: true,
        closable: true,
        onClose: () => this.clearInspectedPoint()
      });
    });
  }

  private facingOf(pos: THREE.Vector3): number {
    this.toCam.copy(this.camera.position).normalize();
    const len = Math.hypot(pos.x, pos.y, pos.z) || 1;
    return (pos.x * this.toCam.x + pos.y * this.toCam.y + pos.z * this.toCam.z) / len;
  }

  private screenOf(pos: THREE.Vector3): [number, number] {
    this.pv.copy(pos).project(this.camera);
    return [
      ((this.pv.x + 1) * 0.5) * this.canvasWidth,
      ((1 - this.pv.y) * 0.5) * this.canvasHeight
    ];
  }

  private pickPin(clientX: number, clientY: number, maxDistance: number): LatitudePairPin | null {
    let bestPin: LatitudePairPin | null = null;
    let minD = maxDistance;

    for (const p of this.pins) {
      if (this.facingOf(p.posA) > 0.12) {
        const [sx, sy] = this.screenOf(p.posA);
        const d = Math.hypot(sx - clientX, sy - clientY);
        if (d < minD) {
          minD = d;
          bestPin = p.data;
        }
      }

      if (this.facingOf(p.posB) > 0.12) {
        const [sx, sy] = this.screenOf(p.posB);
        const d = Math.hypot(sx - clientX, sy - clientY);
        if (d < minD) {
          minD = d;
          bestPin = p.data;
        }
      }

      if (this.facingOf(p.worldPos) > 0.12) {
        const [sx, sy] = this.screenOf(p.worldPos);
        const d = Math.hypot(sx - clientX, sy - clientY);
        if (d < minD) {
          minD = d;
          bestPin = p.data;
        }
      }
    }

    return bestPin;
  }

  /**
   * Directly updates DOM elements using hardware-accelerated translate3d.
   * Completely avoids running Angular Change Detection at 60fps.
   */
  private updatePinsDom() {
    if (!this.pinElements.length) {
      const labels = this.pinLabelRefs?.toArray();
      if (labels) this.pinElements = labels.map(l => l.nativeElement);
    }
    const elements = this.pinElements;
    const cw = this.canvasWidth;
    const ch = this.canvasHeight;
    const activeId = this.state.selectedPair().id;
    const hoverId = this.hoverPin?.id;

    const opActive = this.theme.getTokenOpacity('pin-active', 0.8);
    const opHover = this.theme.getTokenOpacity('pin-hover', 0.7);
    const opDefault = this.theme.getTokenOpacity('pin-default', 0.5);
    const edgePad = 8;

    // Pre-read label dimensions before mutating styles to avoid layout thrashing
    const dims = elements.map(el => ({
      w: el?.offsetWidth || 160,
      h: el?.offsetHeight || 40
    }));

    for (let i = 0; i < this.pins.length; i++) {
      const p = this.pins[i];
      const facingA = this.facingOf(p.posA);
      const facingB = this.facingOf(p.posB);
      // Prefer the westbound pin (North America) so labels stay off the ocean;
      // fall back to the eastbound pin if the westbound pin rotates behind the horizon.
      const anchorPos = facingA > 0.1 ? p.posA : p.posB;
      const facing = facingA > 0.1 ? facingA : facingB;
      const isVisible = facing > 0.1;
      const el = elements[i];
      if (!el) continue;

      if (!isVisible) {
        if (p.lastVisible !== false) {
          el.style.opacity = '0';
          el.style.pointerEvents = 'none';
          p.lastVisible = false;
        }
      } else {
        const horizonFactor = this.math.clamp((facing - 0.1) / 0.35, 0, 1);
        this.pv.copy(anchorPos).project(this.camera);
        const sx = ((this.pv.x + 1) * 0.5) * cw;
        const sy = ((1 - this.pv.y) * 0.5) * ch;
        const { w, h } = dims[i] ?? { w: 160, h: 40 };

        const tx = Math.round(this.math.clamp(sx - w * 0.5, edgePad, Math.max(edgePad, cw - w - edgePad)));
        const ty = Math.round(this.math.clamp(sy - h * 1.25, edgePad, Math.max(edgePad, ch - h - edgePad)));
        el.style.transform = `translate3d(${tx}px, ${ty}px, 0)`;

        const isActive = p.data.id === activeId;
        const isHovered = p.data.id === hoverId;
        const baseOp = isActive ? opActive : (isHovered ? opHover : opDefault);
        el.style.opacity = (baseOp * horizonFactor).toFixed(2);
        el.style.zIndex = isActive ? '3' : (isHovered ? '2' : '1');

        if (p.lastVisible !== true) {
          el.style.pointerEvents = 'auto';
          p.lastVisible = true;
        }
      }
    }
  }

  private animate = (now: number) => {
    this.animId = requestAnimationFrame(this.animate);

    if (typeof document !== 'undefined' && document.hidden) return;
    if (this.state.viewMode() !== 'globe') return;

    const dt = Math.min((now - this.lastTime) / 1000, 0.05);
    this.lastTime = now;

    // Sun follows real UTC time; ease uModeMix toward the selected look (0 = night lights, 1 = day/night)
    this.updateSunDir();
    const targetMix = this.state.globeLook() === 'night' ? 0 : 1;
    if (Math.abs(this.modeMix - targetMix) > 0.001) {
      this.modeMix = THREE.MathUtils.damp(this.modeMix, targetMix, 5.2, dt);
    } else {
      this.modeMix = targetMix;
    }
    for (const m of [this.earthMat, this.innerAtmoMat, this.outerAtmoMat]) {
      if (m) m.uniforms['uModeMix'].value = this.modeMix;
    }

    // Advance seasonal timeline smoothly
    this.state.advanceTime(dt);

    const curMonth = this.state.month();
    const curMode = this.state.sstMode();
    const dMonth = Math.abs(curMonth - this.lastRecolorMonth);

    // Dynamic texture recolor: updates every ~0.033 month step (~15fps), keeping 95% CPU budget free for smooth 60fps orbit
    if (
      dMonth >= 0.033 ||
      (12 - dMonth) <= 0.033 ||
      curMode !== this.lastRecolorMode
    ) {
      this.recolorSstTexture(curMonth, curMode);
    }

    if (this.isIntroAnimating) {
      const elapsed = now - this.introAnimStart;
      const progress = Math.min(1, Math.max(0, elapsed / this.introAnimDuration));
      const ease = 1 - Math.pow(1 - progress, 3);
      this.camera.position.lerpVectors(this.introStartPos, this.introTargetPos, ease);
      this.controls.update();
      this.updatePinsDom();
      this.updatePinScales();
      if (progress >= 1) {
        this.isIntroAnimating = false;
        this.lastCamPos.copy(this.camera.position);
      }
    } else {
      this.updateOrbitRotateSpeed();
      this.controls.update();

      // Fast check: only recalculate pin screen positions and scales when camera actually moves
      const camMoved = this.camera.position.distanceToSquared(this.lastCamPos) > 1e-5;
      if (camMoved) {
        this.updatePinsDom();
        this.updatePinScales();
        this.lastCamPos.copy(this.camera.position);
      }
    }

    if (this.inspectedPoint) {
      this.updateInspectTooltip();
    }

    this.renderer.render(this.scene, this.camera);
  };

  onPointerDown(e: PointerEvent) {
    this.isIntroAnimating = false;
    this.downXY = [e.clientX, e.clientY];
  }

  onPointerUp(e: PointerEvent) {
    if (!this.downXY) return;
    const moved = Math.hypot(e.clientX - this.downXY[0], e.clientY - this.downXY[1]);
    this.downXY = null;
    if (moved > 6) return;

    const hitRadius = this.bp.mobile() ? 44 : 32;
    const hit = this.pickPin(e.clientX, e.clientY, hitRadius);
    if (hit) {
      this.clearInspectedPoint();
      this.ngZone.run(() => this.onPinClick(hit));
      return;
    }

    // Inspect point on land or ocean
    const rect = this.canvasRef.nativeElement.getBoundingClientRect();
    const ndcX = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    this.mouseVec.set(ndcX, ndcY);
    this.raycaster.setFromCamera(this.mouseVec, this.camera);

    const hits = this.globeMesh ? this.raycaster.intersectObject(this.globeMesh) : [];
    if (hits.length > 0) {
      const hitPos = hits[0].point;
      const phi = Math.acos(this.math.clamp(hitPos.y / this.math.R, -1, 1));
      const lat = 90 - phi * (180 / Math.PI);
      const theta = Math.atan2(hitPos.z, -hitPos.x);
      let lon = theta * (180 / Math.PI) - 180;
      lon = ((lon + 180) % 360 + 360) % 360 - 180;

      this.ngZone.run(() => {
        this.setInspectedPoint(lon, lat);
      });
    } else {
      this.ngZone.run(() => {
        this.clearInspectedPoint();
      });
    }
  }

  /**
   * Dynamically rescales pin sprites proportional to camera distance.
   * Keeps pins at a constant, zoom-independent screen pixel size across all zoom levels.
   */
  private updatePinScales() {
    if (!this.camera) return;
    const camPos = this.camera.position;
    const activeId = this.state.selectedPair().id;
    const hoverId = this.hoverPin?.id;
    const isMobile = this.bp.mobile();
    const refDist = 33.0;

    for (const p of this.pins) {
      const isActive = p.data.id === activeId;
      const isHovered = p.data.id === hoverId;
      const baseScale = isMobile ? 1.4 : 0.8;
      const multiplier = isActive ? 1.3 : isHovered ? 1.15 : 1.0;
      const targetScale = baseScale * multiplier;

      if (p.spriteA) {
        p.spriteA.visible = this.facingOf(p.posA) > 0.02;
        const distA = camPos.distanceTo(p.posA);
        const sA = (targetScale / refDist) * distA;
        p.spriteA.scale.set(sA, sA, 1);
      }

      if (p.spriteB) {
        p.spriteB.visible = this.facingOf(p.posB) > 0.02;
        const distB = camPos.distanceTo(p.posB);
        const sB = (targetScale / refDist) * distB;
        p.spriteB.scale.set(sB, sB, 1);
      }
    }

    if (this.inspectPin && this.inspectPin.visible && this.inspectedPoint) {
      const distInspect = camPos.distanceTo(this.inspectedPoint.p);
      const sInspect = (0.48 / refDist) * distInspect;
      this.inspectPin.scale.setScalar(sInspect);
    }
  }

  private updatePinVisuals() {
    if (!this.pinTexActive || !this.pinTexDefault) return;
    const activeId = this.state.selectedPair().id;

    for (const p of this.pins) {
      const isActive = p.data.id === activeId;
      const tex = isActive ? this.pinTexActive : this.pinTexDefault;

      if (p.spriteA) {
        if (p.spriteA.material.map !== tex) {
          p.spriteA.material.map = tex;
          p.spriteA.material.needsUpdate = true;
        }
        p.spriteA.material.opacity = 1.0;
      }

      if (p.spriteB) {
        if (p.spriteB.material.map !== tex) {
          p.spriteB.material.map = tex;
          p.spriteB.material.needsUpdate = true;
        }
        p.spriteB.material.opacity = 1.0;
      }
    }

    this.updatePinScales();
  }

  onPointerMove(e: PointerEvent) {
    if (e.buttons) return;
    const hoverRadius = this.bp.mobile() ? 36 : 24;
    const hit = this.pickPin(e.clientX, e.clientY, hoverRadius);
    if (hit !== this.hoverPin) {
      this.hoverPin = hit;
      this.hoverPair.set(hit);
      this.canvasRef.nativeElement.style.cursor = (hit || this.inspectedPoint) ? 'pointer' : '';
      this.updatePinVisuals();
      this.updatePinsDom();
    }
  }

  onPinHover(pair: LatitudePairPin) {
    if (this.hoverPin !== pair) {
      this.hoverPin = pair;
      this.hoverPair.set(pair);
      this.updatePinVisuals();
      this.updatePinsDom();
    }
  }

  onPinHoverLeave() {
    if (this.hoverPin !== null) {
      this.hoverPin = null;
      this.hoverPair.set(null);
      this.updatePinVisuals();
      this.updatePinsDom();
    }
  }

  onPinClick(pair: LatitudePairPin) {
    this.state.selectPair(pair);
    this.analytics.track('latitude_pair_selected', { pair_id: pair.id });
  }

  getPairTitle(pair: LatitudePairPin): string {
    const t = this.i18n.t() as any;
    const cityA = t[pair.cityAKey] || pair.cityAKey;
    const cityB = t[pair.cityBKey] || pair.cityBKey;
    return `${cityA} – ${cityB}`;
  }

  handleResize() {
    if (!this.canvasRef) return;
    const canvas = this.canvasRef.nativeElement;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    this.canvasWidth = w;
    this.canvasHeight = h;
    this.pinElements = [];

    const isLand = isMobileLandscape();
    const portrait = !isLand && (w / (h || 1) < 0.95 || isAtMost('mobile'));
    const layoutMode: 'portrait' | 'landscape' | 'desktop' = isLand ? 'landscape' : portrait ? 'portrait' : 'desktop';

    if (this.camera && this.renderer) {
      if (this.lastLayoutMode && this.lastLayoutMode !== layoutMode) {
        const targetDist = portrait ? 38 : isLand ? 26 : 33;
        this.camera.position.setLength(targetDist);
      }
      this.lastLayoutMode = layoutMode;

      this.camera.aspect = w / (h || 1);
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(w, h, false);
      this.updatePinsDom();
      this.updatePinScales();
    }
  }
}
