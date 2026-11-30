/**
 * Google Maps links for the driver and riders. Google Maps starts turn-by-turn
 * only when the origin is left out (or is the phone), so the driving links
 * never set one; the rider overview starts at the first remaining stop.
 */
import { describe, expect, it } from 'vitest';
import { GoogleMapsService } from '../../src/services/googleMaps.service';

const service = new GoogleMapsService();
const stop = (i: number) => ({ latitude: 23.7 + i / 100, longitude: 90.4 + i / 100 });
const at = (i: number) => `${(23.7 + i / 100)},${(90.4 + i / 100)}`;

describe('Google Maps navigation links', () => {
  it('drives to the next stop with no origin, in the Maps app or by the Android intent', () => {
    const links = service.buildNextStopLinks({ latitude: 23.7575, longitude: 90.39 });

    expect(links.universal).toBe(
      'https://www.google.com/maps/dir/?api=1&destination=23.7575,90.39&travelmode=driving&dir_action=navigate'
    );
    expect(links.universal).not.toContain('origin=');
    expect(links.android).toBe('google.navigation:q=23.7575,90.39&mode=d');
  });

  it('lists the whole remaining trip in order, with no origin', () => {
    const link = service.buildWholeTripLink([stop(1), stop(2), stop(3)])!;
    const params = new URL(link).searchParams;

    expect(params.get('origin')).toBeNull();
    expect(params.get('waypoints')).toBe(`${at(1)}|${at(2)}`);
    expect(params.get('destination')).toBe(at(3));
    expect(params.get('dir_action')).toBe('navigate');
  });

  it('keeps at most 9 waypoints, the Maps app limit', () => {
    const link = service.buildWholeTripLink(Array.from({ length: 12 }, (_, i) => stop(i)))!;
    const params = new URL(link).searchParams;

    expect(params.get('waypoints')!.split('|')).toEqual(Array.from({ length: 9 }, (_, i) => at(i)));
    expect(params.get('destination')).toBe(at(11));
  });

  it('starts the rider overview at the first remaining stop', () => {
    const params = new URL(service.buildOverviewLink([stop(1), stop(2), stop(3)])!).searchParams;

    expect(params.get('origin')).toBe(at(1));
    expect(params.get('waypoints')).toBe(at(2));
    expect(params.get('destination')).toBe(at(3));
    expect(params.get('dir_action')).toBeNull();
  });

  it('has no trip link once no stop is left', () => {
    expect(service.buildWholeTripLink([])).toBeNull();
    expect(service.buildOverviewLink([])).toBeNull();
  });
});
