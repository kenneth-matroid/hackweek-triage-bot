import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import DetectionGridDisplayImage, {
  DetectionGridDisplayImageProps,
} from '@matroid/matroid-web/src/legacy-components/frontend/views/streams/components/feed_tasks/DetectionGridDisplayImage';
import {
  createKey,
  fuseDetections,
} from '@matroid/common/src/client/frontend_utils';
import { ConfidenceRange } from '@matroid/matroid-web/src/legacy-components/frontend/views/streams/components/feed_tasks/prediction_sidebar_helpers';
import type { DetectionGroup } from '@matroid/matroid-web/src/legacy-components/frontend/views/streams/components/feed_tasks/DetectionGridDisplay';

// The overlay only renders once the image reports it has loaded, so every
// bounding-box assertion has to fire `load` first.
const loadImage = (container: HTMLElement) =>
  fireEvent.load(container.querySelector('img') as HTMLImageElement);

const renderWithImageLoaded = (
  props: DetectionGridDisplayImageProps & Record<string, any>
) => {
  const result = render(<DetectionGridDisplayImage {...props} />);
  loadImage(result.container);

  return result;
};

// The ids of the boxes actually drawn on the image, in paint order.
const drawnBoxIds = () =>
  screen.queryAllByTestId('image-overlay-bbox').map((box) => box.id);

// `performance` is stubbed with jest.fn()s below; re-type it to read the calls.
const measureMock = () => global.performance.measure as jest.Mock;

describe('<DetectionGridDisplayImage />', function () {
  const numRows = 4;
  const numImages = 4;
  const defaultProps = {
    bboxes: [],
    detection: {
      _id: 'detection1',
      detector: {
        _id: 'detector1',
      },
    },
    isDashboard: true,
    isOverlayVisible: true,
    numImages,
    url: '/path/to/image',
    detectorIdLabelColorsMap: { mapping: [], type: 'flatMap' as const },
  };

  beforeAll(() => {
    Object.defineProperty(global, 'performance', {
      writable: true,
      value: {
        getEntriesByType: () =>
          Array.from({ length: numRows * numImages - 1 }, (_, i) => ({
            name: `dashboard load detection_${i}`,
          })),
        getEntriesByName: () => [{ name: 'dashboard mount' }],
        mark: jest.fn(),
        measure: jest.fn(),
      },
    });
  });

  it('should render correctly', () => {
    const { container } = render(
      <DetectionGridDisplayImage {...defaultProps} />
    );

    expect(container).toMatchSnapshot();
  });

  it('reports the loaded image aspect ratio to onImageLoad', () => {
    const naturalSize = { naturalWidth: 300, naturalHeight: 200 };
    const onImageLoad = jest.fn();
    const { container } = render(
      <DetectionGridDisplayImage {...defaultProps} onImageLoad={onImageLoad} />
    );
    const image = container.querySelector('img') as HTMLImageElement;
    Object.defineProperty(image, 'naturalWidth', {
      value: naturalSize.naturalWidth,
    });
    Object.defineProperty(image, 'naturalHeight', {
      value: naturalSize.naturalHeight,
    });

    fireEvent.load(image);

    expect(onImageLoad).toHaveBeenCalledTimes(1);
    expect(onImageLoad).toHaveBeenCalledWith(
      naturalSize.naturalWidth / naturalSize.naturalHeight
    );
  });

  it('should not allow more performance measures than needed', async () => {
    const first = render(<DetectionGridDisplayImage {...defaultProps} />);
    loadImage(first.container);
    expect(measureMock().mock.calls[0]).toEqual([
      `dashboard load detection_${defaultProps.detection._id}`,
      'dashboard mount',
      `dashboard grid detection ${defaultProps.detection._id}`,
    ]);

    Object.defineProperty(global, 'performance', {
      writable: true,
      value: {
        getEntriesByType: () =>
          Array.from({ length: numRows * numImages }, (_, i) => ({
            name: `dashboard load detection_${i}`,
          })),
        getEntriesByName: () => [{ name: 'dashboard mount' }],
        mark: jest.fn(),
        measure: jest.fn(),
      },
    });

    const second = render(<DetectionGridDisplayImage {...defaultProps} />);
    loadImage(second.container);
    expect(measureMock().mock.calls.length).toEqual(0);
  });

  it('stops recording load measures once the dashboard mount mark has been cleared', () => {
    // Dashboard.tsx wipes every mark on a 12h interval, after which a real
    // browser throws from measure() because the start mark no longer exists.
    const previousPerformance = global.performance;
    const mark = jest.fn();
    const measure = jest.fn(() => {
      throw new DOMException(
        "The mark 'dashboard mount' does not exist",
        'SyntaxError'
      );
    });
    Object.defineProperty(global, 'performance', {
      writable: true,
      value: {
        getEntriesByType: () => [],
        getEntriesByName: () => [],
        mark,
        measure,
      },
    });

    const { container } = render(
      <DetectionGridDisplayImage {...defaultProps} />
    );
    loadImage(container);

    expect(mark).not.toHaveBeenCalled();
    expect(measure).not.toHaveBeenCalled();

    Object.defineProperty(global, 'performance', {
      writable: true,
      value: previousPerformance,
    });
  });

  describe('label + range filtering of bounding boxes', () => {
    /* eslint-disable no-magic-numbers */
    const enabledLabelBox = {
      _id: 'box-enabled',
      network: 'detector1',
      boundingBox: { left: 0.1, top: 0.1, width: 0.2, height: 0.2 },
      predictions: [{ label: 'car', score: 0.8, labelIndex: 0 }],
    };
    const disabledLabelBox = {
      _id: 'box-disabled',
      network: 'detector1',
      boundingBox: { left: 0.5, top: 0.5, width: 0.2, height: 0.2 },
      predictions: [{ label: 'truck', score: 0.8, labelIndex: 1 }],
    };
    /* eslint-enable no-magic-numbers */
    const detection = {
      _id: 'detection1',
      detector: { _id: 'detector1' },
      feedTask: { _id: 'ft1' },
      imagePredictions: [enabledLabelBox, disabledLabelBox],
    };

    const enabledCarOnly = {
      [createKey('detector1', 'ft1')]: new Set([0]),
    };
    // eslint-disable-next-line no-magic-numbers
    const carRange: ConfidenceRange = [0.5, 1];
    // eslint-disable-next-line no-magic-numbers
    const truckRange: ConfidenceRange = [0, 0.1];
    const getConfidenceRange = (groupKey: string) =>
      groupKey === 'detector1:car' ? carRange : truckRange;

    it('draws boxes whose label is enabled and omits disabled ones', () => {
      renderWithImageLoaded({
        ...defaultProps,
        isDashboard: false,
        detection,
        visibleMonitoringLabels: enabledCarOnly,
      });

      expect(drawnBoxIds()).toEqual(['box-enabled']);
      expect(screen.getByText('car')).toBeInTheDocument();
      expect(screen.queryByText('truck')).not.toBeInTheDocument();
    });

    it('appends each box confidence to its label only when showConfidence is on', () => {
      const { rerender, container } = renderWithImageLoaded({
        ...defaultProps,
        isDashboard: false,
        detection,
        showConfidence: true,
      });

      expect(screen.getByText('car 80%')).toBeInTheDocument();
      expect(screen.getByText('truck 80%')).toBeInTheDocument();

      rerender(
        <DetectionGridDisplayImage
          {...defaultProps}
          isDashboard={false}
          detection={detection}
          showConfidence={false}
        />
      );
      loadImage(container);

      expect(screen.getByText('car')).toBeInTheDocument();
      expect(screen.queryByText('car 80%')).not.toBeInTheDocument();
    });

    it('draws every label when the feedTask has no entry in visibleMonitoringLabels', () => {
      renderWithImageLoaded({
        ...defaultProps,
        isDashboard: false,
        detection: { ...detection, feedTask: { _id: 'unlisted-ft' } },
        visibleMonitoringLabels: enabledCarOnly,
      });

      expect(drawnBoxIds()).toEqual(['box-enabled', 'box-disabled']);
    });

    it('ignores the label filter on the dashboard, like getVisibleBboxes', () => {
      renderWithImageLoaded({
        ...defaultProps,
        isDashboard: true,
        detection,
        visibleMonitoringLabels: enabledCarOnly,
      });

      expect(drawnBoxIds()).toEqual(['box-enabled', 'box-disabled']);
    });

    it('still applies the confidence range on the dashboard', () => {
      renderWithImageLoaded({
        ...defaultProps,
        isDashboard: true,
        detection,
        visibleMonitoringLabels: enabledCarOnly,
        getConfidenceRange,
      });

      expect(drawnBoxIds()).toEqual(['box-enabled']);
    });

    it('omits out-of-range boxes via getConfidenceRange, keyed by <detectorId>:<label>', () => {
      renderWithImageLoaded({
        ...defaultProps,
        isDashboard: false,
        detection,
        getConfidenceRange,
      });

      expect(drawnBoxIds()).toEqual(['box-enabled']);
    });

    it('draws every box when no filter props are given (dashboard-safe default)', () => {
      renderWithImageLoaded({ ...defaultProps, detection });

      expect(drawnBoxIds()).toEqual(['box-enabled', 'box-disabled']);
    });

    it('is a no-op with an empty visibleMonitoringLabels object', () => {
      renderWithImageLoaded({
        ...defaultProps,
        detection,
        visibleMonitoringLabels: {},
      });

      expect(drawnBoxIds()).toEqual(['box-enabled', 'box-disabled']);
    });

    it('does not filter feedback-replacement predictions', () => {
      // Feedback annotations replace `predictions` entirely, so a restrictive
      // label filter must not reach this branch: the annotation still draws.
      renderWithImageLoaded({
        ...defaultProps,
        isDashboard: false,
        detection,
        showFeedbackAnnotations: true,
        feedbackImage: {
          annotations: [
            {
              _id: 'annotation-1',
              // eslint-disable-next-line no-magic-numbers
              boundingBox: { left: 0.2, top: 0.2, width: 0.3, height: 0.3 },
              label: { humanName: 'truck' },
            },
          ],
        },
        visibleMonitoringLabels: {
          [createKey('detector1', 'ft1')]: new Set([0]),
        },
      });

      expect(drawnBoxIds()).toEqual(['annotation-1']);
      expect(screen.getByText('truck')).toBeInTheDocument();
    });
  });

  describe('fused tile from several monitorings', () => {
    /* eslint-disable no-magic-numbers */
    const forkliftBox = {
      _id: 'box-forklift',
      network: 'forkliftDetector',
      boundingBox: { left: 0.1, top: 0.1, width: 0.2, height: 0.2 },
      predictions: [{ label: 'forklift', score: 0.9, labelIndex: 1 }],
    };
    const palletBox = {
      _id: 'box-pallet',
      network: 'forkliftDetector',
      boundingBox: { left: 0.5, top: 0.5, width: 0.2, height: 0.2 },
      predictions: [{ label: 'pallet', score: 0.8, labelIndex: 0 }],
    };
    /* eslint-enable no-magic-numbers */
    // A "keep empty detections" monitoring writes one of these every frame.
    const emptyDetection = {
      _id: 'dock-detection',
      detector: { _id: 'dockDetector' },
      feedTask: { _id: 'dockFt' },
      detectedAt: '2026-11-06T21:42:10.000Z',
      classesDetected: '',
      predictions: '',
      intermediateDetections: [],
      imagePredictions: [],
    };
    const forkliftDetection = {
      _id: 'forklift-detection',
      detector: { _id: 'forkliftDetector' },
      feedTask: { _id: 'forkliftFt' },
      detectedAt: '2026-11-06T21:42:10.000Z',
      classesDetected: 'forklift,pallet',
      predictions: '',
      intermediateDetections: [],
      imagePredictions: [forkliftBox, palletBox],
    };
    // Index 0 is enabled only on the empty monitoring, index 1 only on the
    // forklift one, so filtering with the wrong monitoring flips both boxes.
    const visibleMonitoringLabels = {
      [createKey('dockDetector', 'dockFt')]: new Set([-1, 0]),
      [createKey('forkliftDetector', 'forkliftFt')]: new Set([1]),
    };

    it.each([
      ['the empty detection first', [emptyDetection, forkliftDetection]],
      ['the empty detection last', [forkliftDetection, emptyDetection]],
    ])(
      'filters each box by its own monitoring with %s',
      (_order, detections) => {
        const group = Object.fromEntries(
          detections.map((detection) => [detection.detector._id, detection])
        ) as unknown as DetectionGroup;
        renderWithImageLoaded({
          ...defaultProps,
          isDashboard: false,
          detection: fuseDetections(detections as any),
          group,
          visibleMonitoringLabels,
        });

        expect(drawnBoxIds()).toEqual(['box-forklift']);
        expect(screen.queryByText('No Detection')).not.toBeInTheDocument();
      }
    );
  });
});
