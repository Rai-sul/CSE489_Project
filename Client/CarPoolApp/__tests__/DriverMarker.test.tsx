import React from 'react';
import { act, render } from '@testing-library/react-native';
import DriverMarker, { glideDuration } from '../components/DriverMarker';

type LatLng = { latitude: number; longitude: number };
type MarkerProps = { coordinate: LatLng; tracksViewChanges?: boolean; children?: React.ReactNode };

const mockAnimate = jest.fn();
let mockMarkerProps: MarkerProps | null = null;

// A Marker that exposes the Android animation command through its ref, and
// remembers the props it was last rendered with.
jest.mock('react-native-maps', () => {
  const ReactModule = require('react');
  const Marker = ReactModule.forwardRef(function Marker(props: MarkerProps, ref: unknown) {
    ReactModule.useImperativeHandle(ref, () => ({ animateMarkerToCoordinate: mockAnimate }));
    mockMarkerProps = props;
    return props.children ?? null;
  });
  return { __esModule: true, default: Marker, Marker };
});

const A = { latitude: 23.8103, longitude: 90.4125 };
const B = { latitude: 23.8111, longitude: 90.4131 };
const C = { latitude: 23.8119, longitude: 90.4137 };

describe('DriverMarker', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockAnimate.mockClear();
    mockMarkerProps = null;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('places the car at the first position without gliding', () => {
    render(<DriverMarker coordinate={A} />);

    expect(mockMarkerProps?.coordinate).toEqual(A);
    expect(mockAnimate).not.toHaveBeenCalled();
  });

  it('glides to a new position over the time since the previous one', () => {
    const screen = render(<DriverMarker coordinate={A} />);

    act(() => {
      jest.advanceTimersByTime(8_000);
    });
    screen.rerender(<DriverMarker coordinate={B} />);

    expect(mockAnimate).toHaveBeenCalledTimes(1);
    expect(mockAnimate).toHaveBeenCalledWith(B, 8_000);
    // The native marker owns the position now; changing the prop would jump.
    expect(mockMarkerProps?.coordinate).toEqual(A);
  });

  it('glides for at least half a second when updates arrive in a burst', () => {
    const screen = render(<DriverMarker coordinate={A} />);

    act(() => {
      jest.advanceTimersByTime(8_000);
    });
    screen.rerender(<DriverMarker coordinate={B} />);
    act(() => {
      jest.advanceTimersByTime(100);
    });
    screen.rerender(<DriverMarker coordinate={C} />);

    expect(mockAnimate).toHaveBeenLastCalledWith(C, 500);
  });

  it('does not glide again for an equal position', () => {
    const screen = render(<DriverMarker coordinate={A} />);

    act(() => {
      jest.advanceTimersByTime(8_000);
    });
    screen.rerender(<DriverMarker coordinate={{ ...A }} />);

    expect(mockAnimate).not.toHaveBeenCalled();
  });

  it('redraws the car view only until the icon has rendered', () => {
    render(<DriverMarker coordinate={A} />);

    expect(mockMarkerProps?.tracksViewChanges).toBe(true);

    act(() => {
      jest.advanceTimersByTime(500);
    });

    expect(mockMarkerProps?.tracksViewChanges).toBe(false);
  });
});

describe('glideDuration', () => {
  it.each([
    [100, 500],
    [500, 500],
    [7_000, 7_000],
    [10_000, 10_000],
    [60_000, 10_000],
  ])('turns %i ms since the last update into a %i ms glide', (elapsed, expected) => {
    expect(glideDuration(elapsed)).toBe(expected);
  });
});
