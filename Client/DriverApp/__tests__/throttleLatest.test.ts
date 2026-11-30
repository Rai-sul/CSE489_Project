import { throttleLatest } from '../src/utils/throttleLatest';

describe('throttleLatest', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('sends the first value at once', () => {
    const send = jest.fn();
    const throttled = throttleLatest(send, 10_000);

    throttled.push('a');

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith('a');
  });

  it('holds values inside the window and sends only the newest when it ends', () => {
    const send = jest.fn();
    const throttled = throttleLatest(send, 10_000);

    throttled.push('a');
    jest.advanceTimersByTime(3_000);
    throttled.push('b');
    jest.advanceTimersByTime(3_000);
    throttled.push('c');
    jest.advanceTimersByTime(3_999);

    expect(send).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(1);

    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith('c');
  });

  it('keeps the spacing after a held value was sent', () => {
    const send = jest.fn();
    const throttled = throttleLatest(send, 10_000);

    throttled.push('a');
    jest.advanceTimersByTime(3_000);
    throttled.push('b');
    jest.advanceTimersByTime(9_000);
    throttled.push('c');
    jest.advanceTimersByTime(7_999);

    expect(send.mock.calls).toEqual([['a'], ['b']]);

    jest.advanceTimersByTime(1);

    expect(send.mock.calls).toEqual([['a'], ['b'], ['c']]);
  });

  it('sends at once again after a quiet window', () => {
    const send = jest.fn();
    const throttled = throttleLatest(send, 10_000);

    throttled.push('a');
    jest.advanceTimersByTime(10_000);
    throttled.push('b');

    expect(send.mock.calls).toEqual([['a'], ['b']]);
  });

  it('holds a value for at most one window when the clock jumps back', () => {
    const send = jest.fn();
    const throttled = throttleLatest(send, 10_000);

    throttled.push('a');
    jest.setSystemTime(Date.now() - 60 * 60_000);
    throttled.push('b');
    jest.advanceTimersByTime(10_000);

    expect(send.mock.calls).toEqual([['a'], ['b']]);
  });

  it('sends at once after the window even if a delayed send never fired', () => {
    // Android stops JS timers while the app is in the background, so a
    // pending delayed send cannot be relied on there.
    const send = jest.fn();
    const throttled = throttleLatest(send, 10_000);

    throttled.push('a');
    jest.advanceTimersByTime(3_000);
    throttled.push('b');
    jest.setSystemTime(Date.now() + 20_000);
    throttled.push('c');

    expect(send.mock.calls).toEqual([['a'], ['c']]);

    jest.advanceTimersByTime(60_000);

    expect(send.mock.calls).toEqual([['a'], ['c']]);
  });

  it('drops a held value when cancelled', () => {
    const send = jest.fn();
    const throttled = throttleLatest(send, 10_000);

    throttled.push('a');
    throttled.push('b');
    throttled.cancel();
    jest.advanceTimersByTime(60_000);

    expect(send.mock.calls).toEqual([['a']]);
  });
});
