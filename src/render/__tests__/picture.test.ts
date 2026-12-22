import { describe, expect, it } from 'vitest';
import { pictureSize } from '../picture';

describe('the size of a picture', () => {
  it('has the long edge asked for, and the shape of the view', () => {
    expect(pictureSize(1360, 600, 3840, 8192)).toEqual([3840, 1694]);
    expect(pictureSize(600, 1360, 3840, 8192)).toEqual([1694, 3840]);
    expect(pictureSize(500, 500, 1000, 8192)).toEqual([1000, 1000]);
  });

  it('is no larger than the device has textures for, nor smaller than a pixel', () => {
    expect(pictureSize(1360, 600, 20000, 8192)).toEqual([8192, 3614]);
    expect(pictureSize(5000, 1, 100, 8192)).toEqual([100, 1]);
    // a pane not laid out yet has no shape
    expect(pictureSize(0, 0, 100, 8192)).toEqual([100, 100]);
  });
});
