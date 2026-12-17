import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// The progress bar of the loading screen is an inline script of index.html. Run it against a
// stand-in page with a clock the test moves.
const index = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const script = /<script>\s*(\/\* 载入进度条[\s\S]*?)<\/script>/.exec(index)?.[1];

function startLoader() {
    let now = 0;
    let frame = null;
    const bar = { style: { transform: '' } };
    const text = { textContent: '5%' };
    const window = {};
    const context = vm.createContext({
        window,
        document: { getElementById: id => (id === 'st-loader-progress-bar' ? bar : id === 'st-loader-progress-text' ? text : null) },
        performance: { now: () => now },
        requestAnimationFrame: callback => { frame = callback; },
        Math,
    });
    vm.runInContext(script, context);
    return {
        progress: window.stLoaderProgress,
        /** Lets time pass, a frame every 100 ms */
        wait(ms) {
            for (let passed = 0; passed < ms; passed += 100) {
                now += 100;
                const callback = frame;
                frame = null;
                callback?.();
            }
        },
        shown: () => Number.parseInt(text.textContent, 10),
        value: () => window.stLoaderProgress.shown(),
    };
}

test('the loading screen has the progress script', () => {
    assert.ok(script?.includes('stLoaderProgress'));
});

test('within a stage the bar first moves quickly towards the next sticking point', () => {
    const loader = startLoader();
    loader.progress.set(35);
    loader.wait(600);
    assert.ok(loader.value() >= 35 && loader.value() < 40, `caught up with the stage: ${loader.value()}`);
    loader.wait(8000);
    assert.ok(loader.value() > 60 && loader.value() < 68, `after 8 s: ${loader.value()}`);
    loader.wait(32000);
    assert.ok(loader.value() > 79 && loader.value() < 86, `after 40 s: ${loader.value()}`);
});

test('however long a stage takes, the number keeps going up and never reaches 99', () => {
    const loader = startLoader();
    loader.progress.set(35);
    const seen = [];
    let last = loader.value();
    for (const minutes of [1, 2, 3, 5, 8, 12, 20, 30]) {
        loader.wait(minutes * 60000 - (seen.at(-1)?.[0] ?? 0) * 60000);
        const value = loader.value();
        assert.ok(value > last, `still moving after ${minutes} min: ${last} -> ${value}`);
        assert.ok(value < 99);
        last = value;
        seen.push([minutes, loader.shown()]);
    }
    // The number on screen changed between each of the first checks, not only the bar
    const numbers = seen.map(([, shown]) => shown);
    assert.ok(numbers[0] >= 83, `after one minute: ${numbers[0]}%`);
    assert.deepEqual([...new Set(numbers.slice(0, 5))], numbers.slice(0, 5), `numbers: ${numbers}`);
    assert.ok(numbers.at(-1) <= 98);
});

test('the first stage does not stop at 33% while the files download', () => {
    const loader = startLoader();
    loader.wait(40000);
    const early = loader.value();
    assert.ok(early > 34 && early < 45, `after 40 s: ${early}`);
    loader.wait(80000);
    assert.ok(loader.value() > early + 5, `after 2 min: ${loader.value()}`);
});

test('a stage reached after a long wait continues from where the bar is, never backwards', () => {
    const loader = startLoader();
    loader.progress.set(35);
    loader.wait(180000);
    const waited = loader.value();
    assert.ok(waited > 85, `after 3 min: ${waited}`);

    loader.progress.set(60);
    loader.wait(300);
    assert.ok(loader.value() >= waited);
    loader.progress.set(80);
    loader.wait(5000);
    const later = loader.value();
    assert.ok(later > waited && later < 99, `stage 80 after the wait: ${later}`);

    loader.progress.set(100);
    loader.wait(500);
    assert.equal(loader.shown(), 100);
});

test('a quick start looks as before: each stage is caught up with within about half a second', () => {
    const loader = startLoader();
    for (const [stage, text] of [[10, 10], [20, 20], [35, 35], [45, 45], [60, 60], [80, 80], [95, 95]]) {
        loader.progress.set(stage);
        loader.wait(700);
        assert.ok(loader.shown() >= text && loader.shown() <= text + 9, `stage ${stage}: ${loader.shown()}%`);
    }
    loader.progress.set(100);
    loader.wait(500);
    assert.equal(loader.shown(), 100);
});
