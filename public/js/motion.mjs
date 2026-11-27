const gait = [
  [-43, 19], [-30, 31], [-9, 38], [15, 26],
  [39, 16], [45, 57], [17, 96], [-25, 66],
];

function legPose(phase, restAngle, restKnee, strength) {
  const step = phase * gait.length;
  const index = Math.floor(step);
  const fraction = step % 1;
  const [angle, knee] = gait[index % gait.length];
  const [nextAngle, nextKnee] = gait[(index + 1) % gait.length];
  return [
    (angle + (nextAngle - angle) * fraction - restAngle) * strength,
    (knee + (nextKnee - knee) * fraction - restKnee) * strength,
  ];
}

// Integrate a ramp-up, cruise, and ramp-down so every track follows the same stride.
export function runningFrames(cycles, samples, continuous = false) {
  const tracks = {
    body: [], frontLeg: [], frontKnee: [], rearLeg: [], rearKnee: [],
    head: [], crest: [], tail: [], speed: [], road: [],
  };
  const attack = 0.19;
  const release = 0.25;
  const total = 1 - (attack + release) / 2;
  const n = (value) => Number(value.toFixed(3));
  const rotate = (value) => ({ transform: 'rotate(' + n(value) + 'deg)' });

  for (let index = 0; index <= samples; index++) {
    const time = index / samples;
    const ramp = Math.min(time / attack, (1 - time) / release, 1);
    const strength = continuous ? 1 : ramp * ramp * (3 - 2 * ramp);
    let distance = time - attack / 2;
    if (time < attack) distance = time * time / (2 * attack);
    if (time > 1 - release) distance = total - (1 - time) ** 2 / (2 * release);
    const phase = cycles * (continuous ? time : distance / total);
    const stride = phase * 2 * Math.PI;
    const lean = (4.5 + Math.sin(stride * 2) * 1.4) * strength;
    const lift = (Math.cos(stride * 2) - 1) * 0.29 * strength;
    const [frontLeg, frontKnee] = legPose(phase, -35, 41, strength);
    const [rearLeg, rearKnee] = legPose(phase + 0.5, 35, 33, strength);

    tracks.body.push({ transform: 'translate(' + n(strength * 0.45) + 'px, ' + n(lift) + 'px) rotate(' + n(lean) + 'deg)' });
    tracks.frontLeg.push(rotate(frontLeg));
    tracks.frontKnee.push(rotate(frontKnee));
    tracks.rearLeg.push(rotate(rearLeg));
    tracks.rearKnee.push(rotate(rearKnee));
    tracks.head.push(rotate(-lean * 0.68 + Math.sin(stride - 0.4) * strength));
    tracks.crest.push(rotate(Math.sin(stride - 0.8) * 5 * strength));
    tracks.tail.push(rotate((-2 + Math.sin(stride - 0.9) * 5) * strength));
    tracks.speed.push({
      transform: 'translateX(' + n(-(0.55 + Math.sin(stride) * 0.45) * strength) + 'px)',
      opacity: n(1 - (0.19 + Math.cos(stride * 2) * 0.15) * strength),
    });
    // A complete dash period restores the starting pattern as the static art takes over.
    tracks.road.push({ strokeDashoffset: n(17 * phase) + 'px' });
  }
  return tracks;
}

function createRunner(mark, duration, cycles, samples, road, onChange = () => {}) {
  const targets = new Map([...mark.querySelectorAll('[data-joint]')].map((element) => [element.dataset.joint, element]));
  if (road) targets.set('road', road);
  let keyframes;
  let playing = [];

  function stop() {
    if (!playing.length) return;
    const effects = playing;
    playing = [];
    effects[0].onfinish = null;
    for (const animation of effects) animation.cancel();
    onChange(false);
  }

  return {
    stop,
    start() {
      if (playing.length) return;
      keyframes ??= runningFrames(cycles, samples, Boolean(road));
      const timing = { duration, iterations: road ? Infinity : 1 };
      playing = [...targets].map(([name, target]) => target.animate(keyframes[name], timing));
      playing[0].onfinish = stop;
      onChange(true);
    },
    get active() { return playing.length > 0; },
  };
}

export function setupMascots(reduced) {
  if (typeof Element.prototype.animate !== 'function') return { stopHero() {}, resumeHero() {} };

  const art = document.querySelector('#runner-parts').content.firstElementChild;
  const mark = document.querySelector('.brand-mark');
  const heroMark = document.querySelector('.overview-mark');
  for (const svg of [mark, heroMark]) svg.replaceChildren(...art.cloneNode(true).childNodes);

  const brand = mark.closest('a');
  const scene = heroMark.parentElement;
  const replay = scene.querySelector('#runner-replay');
  const label = replay.querySelector('span');
  const logo = createRunner(mark, 860, 2, 22);
  const hero = createRunner(heroMark, 440, 1, 24, scene.querySelector('.road-markings'), (active) => {
    label.textContent = active ? 'Stop run' : 'Replay run';
    replay.toggleAttribute('data-running', active);
  });

  let manuallyStopped = false;
  let inView = false;
  const canPlay = () => !reduced.matches && !document.hidden;
  const showHero = () => inView && !scene.closest('[hidden]') && canPlay();

  function playOnEntry() {
    if (!manuallyStopped && showHero()) hero.start();
  }

  function syncMotionPreference() {
    replay.hidden = reduced.matches;
    if (!reduced.matches) {
      playOnEntry();
      return;
    }
    logo.stop();
    hero.stop();
  }

  replay.addEventListener('click', () => {
    manuallyStopped = hero.active;
    if (manuallyStopped) hero.stop();
    else playOnEntry();
  });

  function playLogo() {
    if (canPlay()) logo.start();
  }
  brand.addEventListener('pointerenter', (event) => {
    if (event.pointerType === 'mouse') playLogo();
  });
  brand.addEventListener('focus', () => {
    if (brand.matches(':focus-visible')) playLogo();
  });

  const observer = new IntersectionObserver(([entry]) => {
    inView = entry.isIntersecting;
    if (!inView) hero.stop();
    else playOnEntry();
  }, { threshold: 0.05 });
  observer.observe(scene);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      logo.stop();
      hero.stop();
    } else {
      playOnEntry();
    }
  });
  reduced.addEventListener('change', () => {
    if (reduced.matches && document.activeElement === replay) {
      scene.parentElement.querySelector('a').focus({ preventScroll: true });
    }
    syncMotionPreference();
  });

  syncMotionPreference();
  playLogo();
  return { stopHero: hero.stop, resumeHero: playOnEntry };
}
