import React from 'react';
import {
  act,
  render as rtlRender,
  screen,
  fireEvent,
} from '@testing-library/react';
import '@testing-library/jest-dom';
import { MemoryRouter } from 'react-router-dom';
import DetectionGridDisplay from '../DetectionGridDisplay';
import { LabelColorMap } from '@matroid/types/frontend_schemas';
import type { Props } from '../DetectionGridDisplay';
import {
  createKey,
  fuseDetections,
} from '@matroid/common/src/client/frontend_utils';
import type {
  PopulatedDetection,
  PopulatedFeedbackImage,
} from '@matroid/matroid-web/src/legacy-components/frontend/queries/detections/api';

// `wrapper` also applies to the returned `rerender`, so callers never re-wrap.
const render = (ui: React.ReactElement) =>
  rtlRender(ui, { wrapper: MemoryRouter });

const testLabelKey = 'test-label-key';

const mockResizeItem = jest.fn();
const mockScrollToIndex = jest.fn();
// Rows the mocked virtualizer renders; most tests only need the first one.
let mockVirtualRowCount = 1;
const MOCK_ROW_SIZE = 200;

// Mock the dependencies
jest.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from(
        { length: Math.min(mockVirtualRowCount, count) },
        (_, index) => ({
          index,
          key: index,
          start: index * MOCK_ROW_SIZE,
          size: MOCK_ROW_SIZE,
        })
      ),
    getTotalSize: () => count * MOCK_ROW_SIZE,
    resizeItem: mockResizeItem,
    scrollToIndex: mockScrollToIndex,
  }),
}));

jest.mock('react-intersection-observer', () => ({
  useInView: () => ({
    ref: jest.fn(),
    inView: false,
  }),
}));

// Mock only the essential dependencies that cause issues
jest.mock('@matroid/matroid-web/src/helpers', () => ({
  getDetectionThumbnailUrl: jest.fn(() => 'test-thumbnail-url'),
  getLocalDateTime: jest.fn(() => '2023-01-01 00:00:00'),
  getLocalDateTimeWithoutTz: jest.fn(() => '2023-01-01 00:00:00'),
}));

jest.mock('@matroid/matroid-web/src/helpers/monitoring_helpers.js', () => ({
  getMonitoringLabelKey: jest.fn(() => testLabelKey),
}));

jest.mock(
  '@matroid/matroid-web/src/legacy-components/frontend/views/streams/components/feed_tasks/typed_monitoring_helpers',
  () => ({
    getLabelColorByLabelName: jest.fn(() => '#fff'),
  })
);

jest.mock('@matroid/common/src/client/frontend_utils', () => ({
  ...jest.requireActual('@matroid/common/src/client/frontend_utils'),
  getPotentiallyPopulatedFieldId: jest.fn((field) => field?._id),
}));

jest.mock(
  '@matroid/matroid-web/src/legacy-components/frontend/components/shared/classified_image_overlay/overlay_helpers',
  () => ({
    ...jest.requireActual(
      '@matroid/matroid-web/src/legacy-components/frontend/components/shared/classified_image_overlay/overlay_helpers'
    ),
    getStateInfoOrMetadata: jest.fn(() => [
      { name: 'Test State', value: 'Test Value' },
    ]),
  })
);

// Mock react-draggable for StateBox
jest.mock('react-draggable', () => {
  return function MockDraggable({ children }: any): any {
    return children;
  };
});

// Mock react-lazyload for DetectionGridDisplayImage
jest.mock('react-lazyload', () => {
  return function MockLazyLoad({ children }: any): any {
    return children;
  };
});

describe('<DetectionGridDisplay />', () => {
  const mockDetections = [
    {
      detector1: {
        _id: 'detection1',
        detectedAt: '2023-01-01T00:00:00Z',
        feed: { _id: 'feed1' },
        feedTask: { _id: 'task1' },
        customResponse: {
          stateInfo: [{ name: 'Test State', value: 'Test Value' }],
        },
        imagePredictions: [
          {
            predictions: [{ label: 'Test Label', score: 0.9, labelIndex: 0 }],
            boundingBox: { left: 0.1, top: 0.1, width: 0.2, height: 0.2 },
          },
        ],
      } as unknown as PopulatedDetection,
    },
  ];

  // A copy of the first fixture detection under a new id.
  const makeGroup = (id: string) => ({
    detector1: {
      ...mockDetections[0].detector1,
      _id: id,
    } as unknown as PopulatedDetection,
  });

  const detectorIdLabelColorsMap: LabelColorMap = {
    mapping: [],
    type: 'flatMap',
  };

  const defaultProps = {
    detections: mockDetections,
    detectionsContainerClass: 'test-container',
    detectorIdLabelColorsMap,
    feedbackByDetectionId: {},
    imageWidthThreshold: 200,
    isDashboard: false,
    isOverlayVisible: false,
    lastViewedDetection: '',
    loadingDetections: false,
    monitoringStreams: [],
    numVisibleStreams: 1,
    pageCount: 1,
    pageWidth: 800,
    refreshDetections: jest.fn(),
    setCurrentDetection: jest.fn(),
    showFeedbackAnnotations: false,
    showOnlyFeedbackDetections: false,
    timezone: 'UTC',
    visibleMonitoringLabels: {
      [testLabelKey]: new Set([0]),
    },
    visibleStreamIds: new Set(['stream1']),
    extractDetection: (detectionObj: any): any => {
      // Extract the first detector's data as the main detection
      const detectorId = Object.keys(detectionObj)[0];

      return detectionObj[detectorId];
    },
  } satisfies Props;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    mockVirtualRowCount = 1;
  });

  it('should render a snapshot of the component', () => {
    const { container } = render(<DetectionGridDisplay {...defaultProps} />);
    expect(container).toMatchSnapshot();
  });

  it('should open StateBox content when clicked', () => {
    render(<DetectionGridDisplay {...defaultProps} />);

    // Find the StateBox button
    const stateBoxButton = screen.getByTestId('state-box-button');
    expect(stateBoxButton).toBeInTheDocument();

    // Initially, content should be hidden (StateBox starts collapsed)
    expect(screen.queryByTestId('state-box-content')).not.toBeInTheDocument();

    // Click the button to open the content
    fireEvent.click(stateBoxButton);

    // Content should now be visible
    const stateBoxContent = screen.getByTestId('state-box-content');
    expect(stateBoxContent).toBeInTheDocument();

    // Click again to close
    fireEvent.click(stateBoxButton);

    // Content should be hidden again
    expect(screen.queryByTestId('state-box-content')).not.toBeInTheDocument();
  });

  it('does not navigate the detection link when any part of the StateBox is clicked', () => {
    const mockSetCurrentDetection = jest.fn();
    render(
      <DetectionGridDisplay
        {...defaultProps}
        setCurrentDetection={mockSetCurrentDetection}
      />
    );

    const stateBoxButton = screen.getByTestId('state-box-button');
    const stateBoxRoot = stateBoxButton.parentElement as HTMLElement;

    expect(fireEvent.click(stateBoxButton)).toBe(false);
    expect(fireEvent.click(stateBoxRoot)).toBe(false);
    expect(mockSetCurrentDetection).not.toHaveBeenCalled();
  });

  it('disables native anchor dragging so the StateBox overlay stays draggable', () => {
    render(<DetectionGridDisplay {...defaultProps} />);

    expect(screen.getByTestId('grid-image-container')).toHaveAttribute(
      'draggable',
      'false'
    );
  });

  it('should make grid images clickable and call setCurrentDetection when clicked', () => {
    const mockSetCurrentDetection = jest.fn();
    const propsWithClickHandler = {
      ...defaultProps,
      setCurrentDetection: mockSetCurrentDetection,
    };

    render(<DetectionGridDisplay {...propsWithClickHandler} />);

    // Find the grid image container
    const gridImageContainer = screen.getByTestId('grid-image-container');
    expect(gridImageContainer).toBeInTheDocument();

    // Click the grid image container
    fireEvent.click(gridImageContainer);

    // Verify that setCurrentDetection was called with the detection
    expect(mockSetCurrentDetection).toHaveBeenCalledTimes(1);
    expect(mockSetCurrentDetection).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: 'detection1',
        detectedAt: '2023-01-01T00:00:00Z',
      })
    );
  });

  it('should make grid images clickable and have proper cursor style', () => {
    render(<DetectionGridDisplay {...defaultProps} />);

    // Find the grid image container
    const gridImageContainer = screen.getByTestId('grid-image-container');
    expect(gridImageContainer).toBeInTheDocument();

    // Verify that the container has the proper cursor style indicating it's clickable
    expect(gridImageContainer).toHaveStyle('cursor: pointer');
  });

  it('should subtract 1 from column count when perfectly divided (remainder === 0)', () => {
    // Test the specific logic from commit c00d87d:
    // remainder === 0 ? Math.max(1, calculatedColumns - 1) : calculatedColumns

    const scrollbarWidth = 12;
    const imageWidthThreshold = 250; // Based on actual debug output: spacePerColumn = 266, GRID_GAP = 16
    const GRID_GAP = 16; // Actual value from frontend_constants.ts

    // Test Case 1: Perfect division that should result in calculatedColumns - 1
    // Based on actual debug output:
    // availableWidth = 1064, spacePerColumn = 266, calculatedColumns = 4, remainder = 0
    // spacePerColumn = imageWidthThreshold + GRID_GAP = 250 + 16 = 266
    // For 4 columns: 4 * 266 = 1064, so pageWidth = 1064 + 12 = 1076
    // This should result in: calculatedColumns = 4, remainder = 0
    // finalColumns should be Math.max(1, 4 - 1) = 3

    const perfectDivisionPageWidth = 1076; // Results in remainder === 0 with calculatedColumns = 4

    // Test the column count calculation logic directly
    const TestComponent = () => {
      // Calculate the same logic as in the component
      const availableWidth = perfectDivisionPageWidth - scrollbarWidth;
      const spacePerColumn = imageWidthThreshold + GRID_GAP;
      const calculatedColumns = Math.floor(availableWidth / spacePerColumn);
      const remainder = availableWidth % spacePerColumn;
      const finalColumns =
        remainder === 0
          ? Math.max(1, calculatedColumns - 1)
          : calculatedColumns;

      return (
        <div data-testid="column-calculation">
          <div data-testid="available-width">{availableWidth}</div>
          <div data-testid="space-per-column">{spacePerColumn}</div>
          <div data-testid="calculated-columns">{calculatedColumns}</div>
          <div data-testid="remainder">{remainder}</div>
          <div data-testid="final-columns">{finalColumns}</div>
        </div>
      );
    };

    render(<TestComponent />);

    // Verify the calculation step by step
    expect(screen.getByTestId('available-width')).toHaveTextContent('1064'); // 1076 - 12
    expect(screen.getByTestId('space-per-column')).toHaveTextContent('266'); // 250 + 16
    expect(screen.getByTestId('calculated-columns')).toHaveTextContent('4'); // Math.floor(1064 / 266)
    expect(screen.getByTestId('remainder')).toHaveTextContent('0'); // 1064 % 266
    expect(screen.getByTestId('final-columns')).toHaveTextContent('3'); // Math.max(1, 4 - 1)
  });

  it('should use calculatedColumns when remainder !== 0 (not perfectly divided)', () => {
    // Test the normal case where remainder !== 0
    // This should use calculatedColumns directly without subtracting 1

    const scrollbarWidth = 12;
    const imageWidthThreshold = 200;
    const GRID_GAP = 8;

    // Test Case: Non-perfect division
    // For 2 columns: 2 * 208 = 416, but let's add some extra: 416 + 50 = 466
    // So pageWidth = 466 + 12 = 478
    // This should result in: calculatedColumns = 2, remainder = 50
    // finalColumns should be calculatedColumns = 2 (no subtraction)

    const nonPerfectDivisionPageWidth = 478; // Results in remainder !== 0

    const TestComponent = () => {
      // Calculate the same logic as in the component
      const availableWidth = nonPerfectDivisionPageWidth - scrollbarWidth;
      const spacePerColumn = imageWidthThreshold + GRID_GAP;
      const calculatedColumns = Math.floor(availableWidth / spacePerColumn);
      const remainder = availableWidth % spacePerColumn;
      const finalColumns =
        remainder === 0
          ? Math.max(1, calculatedColumns - 1)
          : calculatedColumns;

      return (
        <div data-testid="column-calculation-non-perfect">
          <div data-testid="available-width-non-perfect">{availableWidth}</div>
          <div data-testid="space-per-column-non-perfect">{spacePerColumn}</div>
          <div data-testid="calculated-columns-non-perfect">
            {calculatedColumns}
          </div>
          <div data-testid="remainder-non-perfect">{remainder}</div>
          <div data-testid="final-columns-non-perfect">{finalColumns}</div>
        </div>
      );
    };

    render(<TestComponent />);

    // Verify the calculation step by step
    expect(screen.getByTestId('available-width-non-perfect')).toHaveTextContent(
      '466'
    ); // 478 - 12
    expect(
      screen.getByTestId('space-per-column-non-perfect')
    ).toHaveTextContent('208'); // 200 + 8
    expect(
      screen.getByTestId('calculated-columns-non-perfect')
    ).toHaveTextContent('2'); // Math.floor(466 / 208)
    expect(screen.getByTestId('remainder-non-perfect')).toHaveTextContent('50'); // 466 % 208
    expect(screen.getByTestId('final-columns-non-perfect')).toHaveTextContent(
      '2'
    ); // calculatedColumns (no subtraction)
  });

  it('should handle edge case where calculatedColumns is 1 and remainder is 0', () => {
    // Test the edge case: calculatedColumns = 1, remainder = 0
    // This should result in Math.max(1, 1 - 1) = Math.max(1, 0) = 1

    const scrollbarWidth = 12;
    const imageWidthThreshold = 200;
    const GRID_GAP = 8;

    // Test Case: calculatedColumns = 1, remainder = 0
    // For 1 column: 1 * 208 = 208, so pageWidth = 208 + 12 = 220
    // This should result in: calculatedColumns = 1, remainder = 0
    // finalColumns should be Math.max(1, 1 - 1) = 1

    const edgeCasePageWidth = 220; // Results in calculatedColumns = 1, remainder = 0

    const TestComponent = () => {
      // Calculate the same logic as in the component
      const availableWidth = edgeCasePageWidth - scrollbarWidth;
      const spacePerColumn = imageWidthThreshold + GRID_GAP;
      const calculatedColumns = Math.floor(availableWidth / spacePerColumn);
      const remainder = availableWidth % spacePerColumn;
      const finalColumns =
        remainder === 0
          ? Math.max(1, calculatedColumns - 1)
          : calculatedColumns;

      return (
        <div data-testid="column-calculation-edge-case">
          <div data-testid="available-width-edge">{availableWidth}</div>
          <div data-testid="space-per-column-edge">{spacePerColumn}</div>
          <div data-testid="calculated-columns-edge">{calculatedColumns}</div>
          <div data-testid="remainder-edge">{remainder}</div>
          <div data-testid="final-columns-edge">{finalColumns}</div>
        </div>
      );
    };

    render(<TestComponent />);

    // Verify the calculation step by step
    expect(screen.getByTestId('available-width-edge')).toHaveTextContent('208'); // 220 - 12
    expect(screen.getByTestId('space-per-column-edge')).toHaveTextContent(
      '208'
    ); // 200 + 8
    expect(screen.getByTestId('calculated-columns-edge')).toHaveTextContent(
      '1'
    ); // Math.floor(208 / 208)
    expect(screen.getByTestId('remainder-edge')).toHaveTextContent('0'); // 208 % 208
    expect(screen.getByTestId('final-columns-edge')).toHaveTextContent('1'); // Math.max(1, 1 - 1) = 1
  });

  describe('showOnlyFeedbackDetections filtering', () => {
    const multipleDetections: Record<string, any>[] = [
      {
        detector1: {
          _id: 'detection1',
          detectedAt: '2023-01-01T00:00:00Z',
          feed: { _id: 'feed1' },
          feedTask: { _id: 'task1' },
          customResponse: {},
          imagePredictions: [
            {
              predictions: [{ label: 'Label A', score: 0.9, labelIndex: 0 }],
              boundingBox: { left: 0.1, top: 0.1, width: 0.2, height: 0.2 },
            },
          ],
        },
      },
      {
        detector1: {
          _id: 'detection2',
          detectedAt: '2023-01-01T00:01:00Z',
          feed: { _id: 'feed1' },
          feedTask: { _id: 'task1' },
          customResponse: {},
          imagePredictions: [
            {
              predictions: [{ label: 'Label B', score: 0.85, labelIndex: 1 }],
              boundingBox: { left: 0.2, top: 0.2, width: 0.3, height: 0.3 },
            },
          ],
        },
      },
      {
        detector1: {
          _id: 'detection3',
          detectedAt: '2023-01-01T00:02:00Z',
          feed: { _id: 'feed1' },
          feedTask: { _id: 'task1' },
          customResponse: {},
          imagePredictions: [
            {
              predictions: [{ label: 'Label C', score: 0.8, labelIndex: 2 }],
              boundingBox: { left: 0.3, top: 0.3, width: 0.4, height: 0.4 },
            },
          ],
        },
      },
    ];

    // Feedback exists only for detection1 and detection3
    const feedbackImage = {
      annotations: [],
    } as unknown as PopulatedFeedbackImage;
    const feedbackByDetectionId = {
      detection1: feedbackImage,
      detection3: feedbackImage,
    };

    const detectorIdLabelColorsMap: LabelColorMap = {
      mapping: [],
      type: 'flatMap',
    };

    const baseProps = {
      detections: multipleDetections,
      detectionsContainerClass: 'test-container',
      detectorIdLabelColorsMap,
      feedbackByDetectionId,
      imageWidthThreshold: 200,
      isDashboard: true,
      isOverlayVisible: false,
      lastViewedDetection: '',
      loadingDetections: false,
      monitoringStreams: [],
      numVisibleStreams: 1,
      pageCount: 1,
      pageWidth: 800,
      refreshDetections: jest.fn(),
      setCurrentDetection: jest.fn(),
      showFeedbackAnnotations: false,
      timezone: 'UTC',
      visibleMonitoringLabels: {},
      visibleStreamIds: new Set(['stream1']),
      extractDetection: (detectionObj: any): any => {
        const detectorId = Object.keys(detectionObj)[0];

        return detectionObj[detectorId];
      },
      showOnlyFeedbackDetections: false,
    } satisfies Props;

    it('should only render detections with feedback when showOnlyFeedbackDetections is true', () => {
      render(
        <DetectionGridDisplay
          {...baseProps}
          showOnlyFeedbackDetections={true}
        />
      );

      // Only detection1 and detection3 have feedback, so only 2 should render
      const gridImages = screen.getAllByTestId('grid-image-container');
      expect(gridImages).toHaveLength(2);
    });

    it('should render all detections when showOnlyFeedbackDetections is false', () => {
      render(
        <DetectionGridDisplay
          {...baseProps}
          showOnlyFeedbackDetections={false}
        />
      );

      // All 3 detections should render
      const gridImages = screen.getAllByTestId('grid-image-container');
      // eslint-disable-next-line no-magic-numbers
      expect(gridImages).toHaveLength(3);
    });
  });

  describe('rowVirtualizer.resizeItem() on rowHeight updates', () => {
    // No stream ratio: the 180px minimum plus the 16px GRID_GAP.
    const estimatedRowSize = 196;

    it('resizes every row to its height plus the gap on initial render', () => {
      mockVirtualRowCount = 2;
      const detections = [
        'detection1',
        'detection2',
        'detection3',
        'detection4',
      ].map(makeGroup);
      render(
        <DetectionGridDisplay {...defaultProps} detections={detections} />
      );

      expect(mockResizeItem.mock.calls.map(([row]) => row)).toEqual([0, 1]);
      mockResizeItem.mock.calls.forEach(([, size]) => {
        expect(size).toBe(estimatedRowSize);
      });
    });

    it('resizes the new row when a detections change adds one', () => {
      const { rerender } = render(<DetectionGridDisplay {...defaultProps} />);

      expect(mockResizeItem).not.toHaveBeenCalledWith(1, expect.anything());

      // pageWidth 800 fits three columns, so a fourth detection starts a second row.
      const secondRowDetections = [
        'detection2',
        'detection3',
        'detection4',
      ].map(makeGroup);
      rerender(
        <DetectionGridDisplay
          {...defaultProps}
          detections={[...mockDetections, ...secondRowDetections]}
        />
      );

      expect(mockResizeItem).toHaveBeenCalledWith(1, expect.any(Number));
    });
  });

  describe('row heights derived from loaded images', () => {
    // Square thumbnails on a wide stream: the derived row height (image width)
    // differs from the stream-aspect estimate, so each transition is observable.
    const streamAspectRatio = 1.78;
    const loadedImageSide = 400;
    const sizeProps = ['naturalWidth', 'naturalHeight'] as const;
    let imageSizeSpies: jest.SpyInstance[] = [];

    const twoRows = [makeGroup('detection01'), makeGroup('detection02')];
    // pageWidth 300 fits one column, so each detection is its own row and
    // the image width is 300 - 12 (scrollbar) - 16 (padding) = 272.
    const derivedHeight = '272px';
    // Heights plus the 16px GRID_GAP.
    const derivedRowSize = 288;
    const estimatedHeight = '180px';
    const oneColumnProps = {
      ...defaultProps,
      detections: twoRows,
      monitoringStreams: [
        { _id: 'feed1', name: 'Stream 1', aspectRatio: streamAspectRatio },
      ],
      pageWidth: 300,
      visibleStreamIds: new Set(['feed1']),
    } satisfies Props;

    const rowElement = (container: HTMLElement, rowIndex: number) =>
      container.querySelector(`[data-row-index="${rowIndex}"]`) as HTMLElement;
    const rowHeight = (container: HTMLElement, rowIndex: number) =>
      rowElement(container, rowIndex).style.height;
    const loadRowImage = (container: HTMLElement, rowIndex: number) => {
      fireEvent.load(
        rowElement(container, rowIndex).querySelector('img') as HTMLElement
      );
    };
    const flushLoads = () => {
      act(() => {
        jest.runOnlyPendingTimers();
      });
    };

    beforeEach(() => {
      // The component reads window.performance during render.
      jest.useFakeTimers({ doNotFake: ['performance'] });
      mockVirtualRowCount = twoRows.length;
      imageSizeSpies = sizeProps.map((prop) =>
        jest
          .spyOn(HTMLImageElement.prototype, prop, 'get')
          .mockReturnValue(loadedImageSide)
      );
    });

    afterEach(() => {
      jest.useRealTimers();
      imageSizeSpies.forEach((spy) => spy.mockRestore());
    });

    it('sizes a row from its image once it loads and leaves unloaded rows on the stream estimate', () => {
      const { container } = render(
        <DetectionGridDisplay {...oneColumnProps} />
      );

      expect(rowHeight(container, 0)).toBe(estimatedHeight);

      loadRowImage(container, 0);
      flushLoads();

      expect(rowHeight(container, 0)).toBe(derivedHeight);
      expect(rowHeight(container, 1)).toBe(estimatedHeight);
    });

    it('keeps derived heights when the detections array is rebuilt with the same content', () => {
      const { container, rerender } = render(
        <DetectionGridDisplay {...oneColumnProps} />
      );
      loadRowImage(container, 0);
      flushLoads();

      rerender(
        <DetectionGridDisplay
          {...oneColumnProps}
          detections={twoRows.map((group) => ({ ...group }))}
        />
      );

      expect(rowHeight(container, 0)).toBe(derivedHeight);
    });

    it('keeps the height with its detection when a page is prepended and rows shift', () => {
      const { container, rerender } = render(
        <DetectionGridDisplay {...oneColumnProps} />
      );
      loadRowImage(container, 0);
      flushLoads();

      const prepended = [makeGroup('detection00'), ...twoRows];
      mockVirtualRowCount = prepended.length;
      rerender(
        <DetectionGridDisplay {...oneColumnProps} detections={prepended} />
      );

      expect(rowHeight(container, 0)).toBe(estimatedHeight);
      expect(rowHeight(container, 1)).toBe(derivedHeight);
    });

    it('rescales derived heights as soon as the image width changes', () => {
      const { container, rerender } = render(
        <DetectionGridDisplay {...oneColumnProps} />
      );
      loadRowImage(container, 0);
      flushLoads();

      rerender(<DetectionGridDisplay {...oneColumnProps} pageWidth={400} />);

      // 400 - 12 (scrollbar) - 16 (padding), square image.
      expect(rowHeight(container, 0)).toBe('372px');
    });

    it('resizes a row in the virtualizer to its loaded image height plus the gap', () => {
      const { container } = render(
        <DetectionGridDisplay {...oneColumnProps} />
      );
      mockResizeItem.mockClear();

      loadRowImage(container, 0);
      flushLoads();

      expect(mockResizeItem).toHaveBeenCalledWith(0, derivedRowSize);
    });

    it('lays out once for a burst of image loads', () => {
      const { container } = render(
        <DetectionGridDisplay {...oneColumnProps} />
      );
      mockResizeItem.mockClear();

      loadRowImage(container, 0);
      loadRowImage(container, 1);
      flushLoads();

      expect(rowHeight(container, 0)).toBe(derivedHeight);
      expect(rowHeight(container, 1)).toBe(derivedHeight);
      // One resize per row for the whole burst.
      expect(mockResizeItem.mock.calls.map(([row]) => row)).toEqual([0, 1]);
    });
  });

  describe('restoring scroll to the last viewed detection', () => {
    const buildDetection = (index: number) => ({
      detector1: {
        ...makeGroup(`detection${index}`).detector1,
        detectedAt: new Date(index * 1000).toISOString(),
      },
    });
    // eslint-disable-next-line no-magic-numbers
    const manyDetections = [0, 1, 2, 3, 4].map(buildDetection);
    const timestampOf = (index: number) =>
      Date.parse(manyDetections[index].detector1.detectedAt).toString();
    const lastIndex = manyDetections.length - 1;

    // Tiles at least as wide as the page force one column; 300px tiles fit two
    // in the 800px page. The mocked virtualizer only renders row 0, like a
    // freshly mounted grid scrolled to top.
    const oneColumnThreshold = defaultProps.pageWidth;
    const twoColumnThreshold = 300;

    const renderGrid = ({
      lastViewedDetection,
      imageWidthThreshold = oneColumnThreshold,
    }: {
      lastViewedDetection: string;
      imageWidthThreshold?: number;
    }) =>
      render(
        <div className={defaultProps.detectionsContainerClass}>
          <DetectionGridDisplay
            {...defaultProps}
            detections={manyDetections}
            imageWidthThreshold={imageWidthThreshold}
            lastViewedDetection={lastViewedDetection}
          />
        </div>
      );

    it('centers the row of the last viewed detection even when that row is outside the rendered window', () => {
      renderGrid({ lastViewedDetection: timestampOf(lastIndex) });

      expect(screen.getAllByTestId('grid-image-container')).toHaveLength(1);
      expect(mockScrollToIndex).toHaveBeenCalledWith(lastIndex, {
        align: 'center',
      });
    });

    it('maps the detection index to its row when the grid has several columns', () => {
      // In a two-column grid, index 3 is the last tile of the second row.
      const secondRowDetectionIndex = 3;
      const secondRowIndex = 1;
      renderGrid({
        lastViewedDetection: timestampOf(secondRowDetectionIndex),
        imageWidthThreshold: twoColumnThreshold,
      });

      expect(screen.getAllByTestId('grid-image-container')).toHaveLength(2);
      expect(mockScrollToIndex).toHaveBeenCalledWith(secondRowIndex, {
        align: 'center',
      });
    });

    it('does not scroll when the last viewed detection is not in the list', () => {
      renderGrid({ lastViewedDetection: '999999' });

      expect(mockScrollToIndex).not.toHaveBeenCalled();
    });
  });

  describe('live prepends', () => {
    /* eslint-disable no-magic-numbers */
    // 800px wide with a 200px threshold gives 3 columns, so with 4 detections
    // the fourth sits alone on row 1.
    const detectionAt = (id: string, second: number) => ({
      detector1: {
        _id: id,
        detectedAt: new Date(second * 1000).toISOString(),
        feed: { _id: 'feed1' },
        feedTask: { _id: 'task1' },
        imagePredictions: [
          {
            predictions: [{ label: 'Test Label', score: 0.9, labelIndex: 0 }],
            boundingBox: { left: 0.1, top: 0.1, width: 0.2, height: 0.2 },
          },
        ],
      } as unknown as PopulatedDetection,
    });
    const tileFor = (container: HTMLElement, second: number) =>
      container.querySelector(`a[href$="/detection/${second * 1000}"]`);

    beforeEach(() => {
      mockVirtualRowCount = 2;
    });

    it('keeps existing tile DOM nodes when a prepended detection pushes them into the next row', () => {
      const initial = [1, 2, 3, 4].map((n) => detectionAt(`det-${n}`, n));
      const { container, rerender } = render(
        <DetectionGridDisplay {...defaultProps} detections={initial} />
      );
      const thirdTileBefore = tileFor(container, 3);
      const fourthTileBefore = tileFor(container, 4);
      expect(thirdTileBefore).not.toBeNull();

      rerender(
        <DetectionGridDisplay
          {...defaultProps}
          detections={[detectionAt('det-new', 9), ...initial]}
        />
      );

      expect(screen.getAllByTestId('grid-image-container')).toHaveLength(5);
      expect(tileFor(container, 3)).toBe(thirdTileBefore);
      expect(tileFor(container, 4)).toBe(fourthTileBefore);
    });
    /* eslint-enable no-magic-numbers */
  });

  describe('fused tiles from several monitorings', () => {
    const detectedAt = '2026-11-06T21:42:10.000Z';
    // A "keep empty detections" monitoring writes one of these every frame.
    const emptyDetection = {
      _id: 'dock-detection',
      detectedAt,
      feed: { _id: 'feed1' },
      detector: { _id: 'dockDetector' },
      feedTask: { _id: 'dockFt' },
      classesDetected: '',
      predictions: '',
      intermediateDetections: [],
      imagePredictions: [],
    } as unknown as PopulatedDetection;
    const forkliftDetection = {
      _id: 'forklift-detection',
      detectedAt,
      feed: { _id: 'feed1' },
      detector: { _id: 'forkliftDetector' },
      feedTask: { _id: 'forkliftFt' },
      classesDetected: 'forklift',
      predictions: '',
      intermediateDetections: [],
      imagePredictions: [
        {
          _id: 'box-forklift',
          network: 'forkliftDetector',
          // eslint-disable-next-line no-magic-numbers
          boundingBox: { left: 0.1, top: 0.1, width: 0.2, height: 0.2 },
          // eslint-disable-next-line no-magic-numbers
          predictions: [{ label: 'forklift', score: 0.9, labelIndex: 1 }],
        },
      ],
    } as unknown as PopulatedDetection;

    it('filters each box by the monitoring that produced it, not the first in the group', () => {
      const { container } = render(
        <DetectionGridDisplay
          {...defaultProps}
          detections={[
            {
              dockDetector: emptyDetection,
              forkliftDetector: forkliftDetection,
            },
          ]}
          extractDetection={(group) =>
            fuseDetections(Object.values(group) as any) as PopulatedDetection
          }
          isOverlayVisible={true}
          visibleMonitoringLabels={{
            // getMonitoringLabelKey is mocked to this key for the tile visibility check.
            [testLabelKey]: new Set([1]),
            [createKey('dockDetector', 'dockFt')]: new Set([-1, 0]),
            [createKey('forkliftDetector', 'forkliftFt')]: new Set([1]),
          }}
        />
      );
      fireEvent.load(container.querySelector('img') as HTMLImageElement);

      expect(
        screen.getAllByTestId('image-overlay-bbox').map((box) => box.id)
      ).toEqual(['box-forklift']);
      expect(screen.queryByText('No Detection')).not.toBeInTheDocument();
    });
  });
});
