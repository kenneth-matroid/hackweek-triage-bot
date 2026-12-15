/* eslint-disable no-magic-numbers */
import React from 'react';
import DetectionViewWithQueryClient, {
  type DetectionViewProps,
} from '@matroid/matroid-web/src/legacy-components/frontend/views/streams/components/feed_tasks/DetectionView';
import {
  getLocalDateTime,
  getLocalDateTimeWithoutTz,
  DEFAULT_MONITORING_COLOR,
} from '@matroid/matroid-web/src/helpers';
import { render, fireEvent, waitFor, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { setPrimaryScrollbarVisibility } from '@matroid/common/src/client/frontend_utils';
import { DETECTOR_TYPES } from '@matroid/common/src/shared_constants';
import type { FeedTask } from '@matroid/types/frontend_schemas';

jest.mock('@matroid/common/src/client/frontend_utils', () => ({
  ...jest.requireActual('@matroid/common/src/client/frontend_utils'),
  setPrimaryScrollbarVisibility: jest.fn(),
}));

jest.mock(
  '@matroid/matroid-web/src/legacy-components/frontend/components/permissions/Can',
  () =>
    ({ children }) =>
      <>{children}</>
);

// The clip download modal preloads the ffmpeg wasm core when opened; keep it
// inert under jsdom so no real fetch/instantiation is attempted.
jest.mock('@ffmpeg/ffmpeg/dist/ffmpeg.min.js', () => ({
  createFFmpeg: jest.fn(() => ({
    load: jest.fn().mockResolvedValue(null),
    run: jest.fn(),
    FS: jest.fn(),
    isLoaded: () => false,
  })),
}));

// The real recording player spins up HLS playback; a stub that records its
// initialTimestamp is all the view-toggle tests need. It still renders a real
// TransformComponent - the surrounding TransformWrapper throws without one.
jest.mock(
  '@matroid/matroid-web/src/legacy-components/frontend/views/streams/components/stream_viewer/StreamViewerContainer',
  () => ({
    __esModule: true,
    default: (props: { initialTimestamp: number }) => {
      const MockReact = jest.requireActual('react');
      const { TransformComponent } = jest.requireActual(
        '@matroid/matroid-web/src/contexts/zoom-scale-context'
      );

      return MockReact.createElement(
        TransformComponent,
        null,
        MockReact.createElement('div', {
          'data-testid': 'stream-viewer-container',
          'data-initial-timestamp': props.initialTimestamp,
        })
      );
    },
  })
);

// The feedback editor is a heavyweight canvas host; the picker tests only
// need to observe which detector/item the view hands it.
jest.mock(
  '@matroid/matroid-web/src/legacy-components/frontend/components/feedback/FeedbackEditorManager',
  () => ({
    __esModule: true,
    default: (props: { detector: { _id: string }; itemId: string }) => {
      const MockReact = jest.requireActual('react');

      return MockReact.createElement('div', {
        'data-testid': 'feedback-editor-manager',
        'data-detector-id': props.detector?._id,
        'data-item-id': props.itemId,
      });
    },
  })
);

describe('<DetectionView />', function () {
  const detectedAtTimestamp = 1603402316605;
  const hourTimestamp = 1603400400000;
  const detectedAt = new Date(detectedAtTimestamp);
  const testColor = 'rgb(255, 0, 0)';
  const catDogDetection = {
    _id: 'detection1Id',
    screenshotUrl: 'screenshot-url.jpg',
    gridthumbnailUrl: 'thumbnail-url.jpg',
    detector: {
      _id: 'catDogDetectorId',
      outputToHumanLabel: ['cat', 'dog'],
      outputToClasses: ['classCatId', 'classDogId'],
      detectorType: 'single_shot_detector',
    },
    feedTask: {
      _id: 'catDogFeedTaskId',
      permissionLevel: 'private',
      detection: { detectorName: 'cat dog' },
    },
    imagePredictions: [
      {
        network: 'catDogDetectorId',
        predictions: [
          { label: 'cat', score: 0.8 },
          { label: 'dog', score: 0.01 },
        ],
      },
    ],
    detectedAt,
  };
  const emotionDetection = {
    _id: 'emotionDetectionId',
    screenshotUrl: 'screenshot-url2.jpg',
    gridthumbnailUrl: 'thumbnail-url2.jpg',
    detector: {
      _id: 'emotionDetectorId',
    },
    feedTask: {
      _id: 'emotionFeedTaskId',
    },
    imagePredictions: [
      {
        network: 'emotionDetectorId',
        predictions: [{ label: 'happy', score: 0.5 }],
      },
    ],
  };
  const detections = [
    {
      catDogDetectorId: catDogDetection,
    },
    {
      emotionDetectorId: emotionDetection,
    },
  ];
  const timezone = 'America/Los_Angeles';
  const historyMock = {
    push: jest.fn(),
    location: { search: '' },
  };

  const renderView = (props: DetectionViewProps) => {
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    const viewUi = (viewProps: DetectionViewProps) => (
      <QueryClientProvider client={queryClient}>
        <DetectionViewWithQueryClient {...viewProps} />
      </QueryClientProvider>
    );
    const view = render(viewUi(props));

    return {
      ...view,
      rerenderView: (nextProps: DetectionViewProps) =>
        view.rerender(viewUi(nextProps)),
    };
  };

  /** Real polygon coords so the focus-area overlay actually renders. */
  const withFocusAreaCoords = (props: DetectionViewProps) => {
    const focusArea = (props.taskObjs as any).catDogFeedTaskId.region
      .focusAreas[0];
    focusArea.coords = [['0.2,0.3', '0.8,0.3', '0.8,0.7', '0.2,0.7']];
    focusArea.negativeCoords = [];

    return props;
  };

  // Overlay sizes from layout dimensions, which jsdom does not compute.
  const loadSnapshotImage = (container: HTMLElement) => {
    const img = container.querySelector(
      '.DetectionSnapshotFrame img'
    ) as HTMLImageElement;
    Object.defineProperty(img, 'offsetWidth', {
      value: 100,
      configurable: true,
    });
    Object.defineProperty(img, 'offsetHeight', {
      value: 80,
      configurable: true,
    });
    fireEvent.load(img);

    return img;
  };

  const focusAreaSvg = (container: HTMLElement) =>
    container.querySelector('svg.stream-region-selector');

  const focusAreaToggleButton = (container: HTMLElement) =>
    container.querySelector('.focus-area-toggle-button') as Element;

  beforeEach(() => {
    // Cleared here rather than afterEach: RTL unmounts after afterEach runs,
    // so unmount-time calls would leak into the next test's counts.
    jest.clearAllMocks();
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  it('should match snapshot', () => {
    const { container } = renderView(generateDefaultProps());

    expect(container).toMatchSnapshot();
  });

  it('should hide window scrollbar when mounted and show when unmounted', () => {
    const { unmount } = renderView(generateDefaultProps());

    expect(setPrimaryScrollbarVisibility).toHaveBeenCalledTimes(1);
    expect(setPrimaryScrollbarVisibility).toHaveBeenCalledWith(false);

    unmount();

    expect(setPrimaryScrollbarVisibility).toHaveBeenCalledTimes(2);
    expect(setPrimaryScrollbarVisibility).toHaveBeenNthCalledWith(2, true);
  });

  it('sizes the focus-area overlay from the image layout size, not the zoomed bounding rect, so it stays aligned when zoomed in', () => {
    const props = withFocusAreaCoords(generateDefaultProps());
    const { container } = renderView(props);
    const img = loadSnapshotImage(container);

    // Simulate a zoomed-in image: the shared zoom transform makes the on-screen
    // rect 3x the layout size, while offsetWidth/Height stay at the layout size.
    img.getBoundingClientRect = () =>
      ({
        width: 300,
        height: 240,
        top: 0,
        left: 0,
        right: 300,
        bottom: 240,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect);

    fireEvent.click(focusAreaToggleButton(container));

    const svg = focusAreaSvg(container);
    expect(svg).not.toBeNull();

    // The overlay must be sized from the layout dimensions so the shared zoom
    // transform scales it exactly like the image; using the zoomed bounding rect
    // double-applies the zoom and throws the focus area off its FOV.
    expect(svg?.getAttribute('width')).toBe('100');
    expect(svg?.getAttribute('height')).toBe('80');
  });

  it('draws the focus-area strokes at their authored width when nothing is zoomed', () => {
    const { container } = renderView(
      withFocusAreaCoords(generateDefaultProps())
    );
    loadSnapshotImage(container);
    fireEvent.click(focusAreaToggleButton(container));

    const svg = focusAreaSvg(container) as SVGElement;

    const outlineWidths = [...svg.querySelectorAll('use[stroke-width]')].map(
      (el) => el.getAttribute('stroke-width')
    );
    const splitWidths = [...svg.querySelectorAll('line')].map((el) =>
      el.getAttribute('stroke-width')
    );

    expect(outlineWidths.length).toBeGreaterThan(0);
    expect(new Set(outlineWidths)).toEqual(new Set(['2']));
    expect(splitWidths.length).toBeGreaterThan(0);
    expect(new Set(splitWidths)).toEqual(new Set(['4']));
  });

  it('should redirect to the grid view URL if the Detection Grid button is clicked', () => {
    const props = {
      ...generateDefaultProps(),
      history: historyMock,
    };
    const { container } = renderView(props);

    fireEvent.click(
      container.querySelector(
        '.DetectionView-detection-grid-btn button'
      ) as Element
    );

    expect(historyMock.push.mock.calls[0]).toEqual([
      `/streams/${props.stream._id}/detection/grid/${hourTimestamp}`,
    ]);
  });

  it('should keep the Detection Grid button available while viewing the clip', () => {
    const props = {
      ...generateDefaultProps(),
      history: historyMock,
      shouldShowVideoInitially: true,
    };
    const { container } = renderView(props);

    expect(screen.getByTestId('stream-viewer-container')).toBeInTheDocument();

    fireEvent.click(
      container.querySelector(
        '.DetectionView-detection-grid-btn button'
      ) as Element
    );

    expect(historyMock.push).toHaveBeenLastCalledWith(
      `/streams/${props.stream._id}/detection/grid/${hourTimestamp}`
    );
  });

  it('keeps only the hour time range params when going back to the grid', () => {
    const props = {
      ...generateDefaultProps(),
      history: {
        push: jest.fn(),
        location: { search: '?time=1&from=05%3A00&to=10%3A30&sidebar=open' },
      },
      showGridView: true,
    };
    const { container } = renderView(props);

    fireEvent.click(
      container.querySelector(
        '.DetectionView-detection-grid-btn button'
      ) as Element
    );

    expect(props.history.push).toHaveBeenCalledWith(
      `/streams/${props.stream._id}/detection/grid/${hourTimestamp}?from=05%3A00&to=10%3A30`
    );
  });

  it('should display focus area when there is a monitoring that do not have focus area set on the same detection', () => {
    const props = withFocusAreaCoords(generateDefaultProps());
    const starsDetection = {
      _id: 'detection2Id',
      screenshotUrl: 'screenshot-url.jpg',
      detector: {
        _id: 'starsDetectorId',
        outputToHumanLabel: ['star1', 'star2'],
        outputToClasses: ['classStar1Id', 'classStar2Id'],
      },
      feedTask: { _id: 'starsFeedTaskId', permissionLevel: 'private' },
      imagePredictions: [{ network: 'starsDetectorId', predictions: ['p1'] }],
      detectedAt,
    };
    const multipleDetectorDetection = {
      catDogDetectorId: props.detectionObj.catDogDetectorId,
      starsDetectorId: starsDetection,
    };
    props.detectionObj = multipleDetectorDetection;
    props.detectors.starsDetectorId = { humanName: 'stars' };
    props.taskObjs.starsFeedTaskId = { region: { focusAreas: [] } };

    const { container } = renderView(props);
    loadSnapshotImage(container);

    // Only one monitoring has a focus area, so the single-area button shows.
    expect(
      container.querySelector('.multi-focus-area-toggle-button')
    ).toBeNull();
    fireEvent.click(focusAreaToggleButton(container));

    expect(focusAreaSvg(container)).not.toBeNull();
  });

  function setupMultiFocusAreaProps({
    ageRangeTaskObj,
  }: { ageRangeTaskObj?: FeedTask } = {}) {
    const props = generateDefaultProps();
    const ageRangeDetection = {
      _id: 'detection3Id',
      screenshotUrl: 'screenshot-url.jpg',
      detector: {
        _id: 'ageRangeDetectorId',
        outputToHumanLabel: ['10-19', '20-29'],
        outputToClasses: ['age10classId', 'age20classId'],
      },
      feedTask: {
        _id: 'ageRangeFeedTaskId',
        name: 'Age Range Monitor',
        permissionLevel: 'private',
      },
      imagePredictions: [
        {
          network: 'ageRangeDetectorId',
          predictions: [{ label: '10-19', score: 0.9 }],
        },
      ],
      detectedAt,
    };
    const multipleDetectorDetection = {
      catDogDetectorId: props.detections[0].catDogDetectorId,
      ageRangeDetectorId: ageRangeDetection,
    };
    props.detections = [multipleDetectorDetection];
    props.detectionObj = multipleDetectorDetection;
    props.detectors.ageRangeDetectorId = { humanName: 'age range' };
    props.taskObjs.ageRangeFeedTaskId = ageRangeTaskObj ?? {
      detection: { detectorName: 'age range' },
      region: {
        focusAreas: [
          {
            _id: 'ageRangeFocusId',
            start: detectedAt.getTime() - 1000,
            end: null,
          },
        ],
      },
    };
    props.taskObjs.catDogFeedTaskId = {
      ...props.taskObjs.catDogFeedTaskId,
      detection: { detectorName: 'cat dog' },
    };

    return props;
  }

  const popoverItemTexts = (container: HTMLElement) => {
    fireEvent.click(
      container.querySelector('.multi-focus-area-toggle-button') as Element
    );

    return [...document.querySelectorAll('.focus-area-toggle-list-item')].map(
      (item) => item.textContent
    );
  };

  it('should display multi focus area button when there are multiple monitorings with focus area on the same detection', () => {
    const props = setupMultiFocusAreaProps();

    const { container } = renderView(props);

    expect(
      container.querySelector('.multi-focus-area-toggle-button')
    ).not.toBeNull();
  });

  it('should render detector names sourced from taskObjs in the multi focus area popover (regression: #19590)', () => {
    // Reproduces the crash from issue #19590: post-PR-#19275, the populated
    // feedTask from get_detections no longer carries detection.detectorName,
    // so the popover must read it from taskObjs.
    const props = setupMultiFocusAreaProps();

    const { container } = renderView(props);

    expect(popoverItemTexts(container)).toEqual(['cat dog', 'age range']);
  });

  it('should fall back to feedTask.name when taskObjs does not carry the detector name', () => {
    const props = setupMultiFocusAreaProps({
      ageRangeTaskObj: {
        region: {
          focusAreas: [
            {
              _id: 'ageRangeFocusId',
              start: detectedAt.getTime() - 1000,
              end: null,
            },
          ],
        },
      } as unknown as FeedTask,
    });

    const { container } = renderView(props);

    expect(popoverItemTexts(container)).toEqual([
      'cat dog',
      'Age Range Monitor',
    ]);
  });

  it('should navigate between detections using arrows', () => {
    const handleDateChange = jest.fn();
    const props = {
      ...generateDefaultProps(),
      handleDateChange,
      prevDetection: {
        ...detections[0],
        _id: 'detection2Id',
        detectedAt: 1603402316600,
      },
      nextDetection: {
        ...detections[0],
        _id: 'detection3Id',
        detectedAt: 1603402316610,
      },
    };

    const { container } = renderView(props);

    fireEvent.click(
      container.querySelector('.DetectionView-previous') as Element
    );
    expect(handleDateChange).toHaveBeenCalledTimes(1);

    fireEvent.click(container.querySelector('.DetectionView-next') as Element);
    expect(handleDateChange).toHaveBeenCalledTimes(2);
  });

  it('ignores hotkeys while the clip download modal is open', async () => {
    const handleDateChange = jest.fn();
    const base = generateDefaultProps();
    const props = {
      ...base,
      handleDateChange,
      nextDetection: {
        ...detections[0],
        _id: 'detection3Id',
        detectedAt: 1603402316610,
      },
      stream: {
        ...base.stream,
        recording: { enabled: true, retentionDays: 30 },
      },
    };

    renderView(props);

    fireEvent.click(screen.getByTestId('download-detection-clip-button'));
    await waitFor(() =>
      expect(screen.getByText('Download recording clip')).toBeInTheDocument()
    );

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    fireEvent.keyDown(window, { key: ' ' });

    expect(handleDateChange).not.toHaveBeenCalled();
    expect(screen.queryByTestId('stream-viewer-container')).toBeNull();
  });

  it('should properly handle image error', () => {
    const props = generateDefaultProps();

    props.detectionObj = {
      catDogDetectorId: {
        ...props.detections[0].catDogDetectorId,
        screenshotUrl: 'x',
      },
    };

    const { container } = renderView(props);
    fireEvent.error(
      container.querySelector('.DetectionSnapshotFrame img') as HTMLImageElement
    );

    expect(screen.getByText('Problem with loading image.')).toBeInTheDocument();
  });

  it('should be able to view recording when looking at a detection', () => {
    renderView(generateDefaultProps());

    expect(screen.queryByTestId('stream-viewer-container')).toBeNull();

    fireEvent.keyDown(window, { key: ' ' });

    expect(screen.getByTestId('stream-viewer-container')).toBeInTheDocument();
  });

  it('should not toggle view on spacebar for push image streams (videoStream is false)', () => {
    const base = generateDefaultProps();
    const props = {
      ...base,
      stream: {
        ...base.stream,
        videoStream: false,
      },
    };

    renderView(props);

    fireEvent.keyDown(window, { key: ' ' });

    expect(screen.queryByTestId('stream-viewer-container')).toBeNull();
  });

  it('should display correct stream name', () => {
    const props = generateDefaultProps();
    const { container } = renderView(props);

    const headerTitle = container.querySelector(
      '.DetectionView-header-title span'
    ) as Element;
    expect(headerTitle.textContent).toBe(props.stream.name);
  });

  describe('Display focus area', () => {
    it('toggles the focus area overlay on click', () => {
      const { container } = renderView(
        withFocusAreaCoords(generateDefaultProps())
      );
      loadSnapshotImage(container);

      fireEvent.click(focusAreaToggleButton(container));
      expect(focusAreaSvg(container)).not.toBeNull();

      fireEvent.click(focusAreaToggleButton(container));
      expect(focusAreaSvg(container)).toBeNull();
    });

    it('clears a shown focus area when detectionIdx changes', () => {
      const props = withFocusAreaCoords(generateDefaultProps());
      const { container, rerenderView } = renderView(props);
      loadSnapshotImage(container);

      fireEvent.click(focusAreaToggleButton(container));
      expect(focusAreaSvg(container)).not.toBeNull();

      rerenderView({ ...props, detectionIdx: props.detectionIdx + 1 });

      expect(focusAreaSvg(container)).toBeNull();
    });
  });

  describe('add detections', () => {
    const giveFeedbackButton = () =>
      screen.queryByRole('button', { name: 'Give feedback' });

    it('should allow users to add detections for object localizers detectors', () => {
      renderView(generateDefaultProps());

      expect(giveFeedbackButton()).toBeInTheDocument();
    });

    it('should allow users to add detections for facial recognition detectors', () => {
      const props = generateDefaultProps();

      props.detectionObj.catDogDetectorId.detector.detectorType =
        'facial_recognition';
      renderView(props);

      expect(giveFeedbackButton()).toBeInTheDocument();
    });

    it('should allow users to add detections for facial characteristics detectors', () => {
      const props = generateDefaultProps();

      props.detectionObj.catDogDetectorId.detector.detectorType =
        'facial_characteristics';
      renderView(props);

      expect(giveFeedbackButton()).toBeInTheDocument();
    });

    it('should allow users to add detections for face detectors', () => {
      const props = generateDefaultProps();

      props.detectionObj.catDogDetectorId.detector.detectorType =
        'face_detector';
      renderView(props);

      expect(giveFeedbackButton()).toBeInTheDocument();
    });

    it('should not allow users to add detections for natural imagery detectors', () => {
      const props = generateDefaultProps();
      props.detectionObj.catDogDetectorId.detector.detectorType = 'general';
      renderView(props);

      expect(giveFeedbackButton()).toBeNull();
    });

    it('should allow users to add detections for view only monitorings', () => {
      const props = {
        ...generateDefaultProps(),
        isViewOnly: true,
      };

      props.detectionObj.catDogDetectorId.detector.detectorType =
        'facial_recognition';
      renderView(props);

      expect(giveFeedbackButton()).toBeInTheDocument();
    });
  });

  describe('feedback detector picker (issue #19048)', () => {
    const buildSecondFeedbackableDetection = () => ({
      _id: 'starsDetectionId',
      screenshotUrl: 'screenshot-url.jpg',
      detector: {
        _id: 'starsDetectorId',
        humanName: 'stars',
        outputToHumanLabel: ['star1', 'star2'],
        outputToClasses: ['classStar1Id', 'classStar2Id'],
        detectorType: 'single_shot_detector',
      },
      feedTask: {
        _id: 'starsFeedTaskId',
        permissionLevel: 'private',
        name: 'Stars Monitor',
        detection: { detectorName: 'stars' },
      },
      imagePredictions: [
        {
          network: 'starsDetectorId',
          predictions: [{ label: 'star1', score: 0.7 }],
        },
      ],
      detectedAt,
    });

    const setupMultiDetectorProps = () => {
      const props = generateDefaultProps();
      // Stable names for the picker's "<task>: <detector>" option titles.
      props.detectionObj.catDogDetectorId.feedTask.name = 'Cat Dog Monitor';
      props.detectionObj.catDogDetectorId.detector.humanName = 'cat dog';
      props.detectionObj = {
        catDogDetectorId: props.detectionObj.catDogDetectorId,
        starsDetectorId: buildSecondFeedbackableDetection(),
      };

      return props;
    };

    const startEditingFeedback = async () => {
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Give feedback' }));

      return user;
    };

    const editorStub = () => screen.getByTestId('feedback-editor-manager');

    /** antd v6 option elements portal to the body with the title as an attribute. */
    const pickerOptionTitles = async (
      user: ReturnType<typeof userEvent.setup>
    ) => {
      await user.click(screen.getByRole('combobox'));
      await waitFor(() =>
        expect(
          document.querySelectorAll('.ant-select-item-option').length
        ).toBeGreaterThan(0)
      );

      return [...document.querySelectorAll('.ant-select-item-option')].map(
        (option) => option.getAttribute('title')
      );
    };

    it('does not render the picker when only one detector supports feedback', async () => {
      renderView(generateDefaultProps());
      await startEditingFeedback();

      expect(editorStub()).toBeInTheDocument();
      expect(screen.queryByTestId('feedback-detector-picker')).toBeNull();
    });

    it('renders the picker with both detectors when more than one supports feedback', async () => {
      renderView(setupMultiDetectorProps());
      const user = await startEditingFeedback();

      expect(
        screen.getByTestId('feedback-detector-picker')
      ).toBeInTheDocument();
      expect(await pickerOptionTitles(user)).toEqual([
        'Cat Dog Monitor: cat dog',
        'Stars Monitor: stars',
      ]);
    });

    it('passes the first detector to FeedbackEditorManager by default', async () => {
      renderView(setupMultiDetectorProps());
      await startEditingFeedback();

      expect(editorStub()).toHaveAttribute(
        'data-detector-id',
        'catDogDetectorId'
      );
      expect(editorStub()).toHaveAttribute('data-item-id', 'detection1Id');
    });

    it('switches FeedbackEditorManager to the selected detector when the picker changes', async () => {
      renderView(setupMultiDetectorProps());
      const user = await startEditingFeedback();

      await pickerOptionTitles(user);
      await user.click(
        document.querySelector(
          '.ant-select-item-option[title="Stars Monitor: stars"]'
        ) as Element
      );

      expect(editorStub()).toHaveAttribute(
        'data-detector-id',
        'starsDetectorId'
      );
      expect(editorStub()).toHaveAttribute('data-item-id', 'starsDetectionId');
    });

    it('resets the selected detector when detectionIdx changes', async () => {
      const props = setupMultiDetectorProps();
      const { rerenderView } = renderView(props);
      const user = await startEditingFeedback();

      await pickerOptionTitles(user);
      await user.click(
        document.querySelector(
          '.ant-select-item-option[title="Stars Monitor: stars"]'
        ) as Element
      );
      expect(editorStub()).toHaveAttribute(
        'data-detector-id',
        'starsDetectorId'
      );

      rerenderView({ ...props, detectionIdx: 1 });

      expect(editorStub()).toHaveAttribute(
        'data-detector-id',
        'catDogDetectorId'
      );
    });
  });

  describe('Snapshot and recording toggle button', () => {
    (global.window as any).$ = () => ({
      css: () => {},
      addClass: () => {},
      removeClass: () => {},
    });
    const timestamp = Date.now() - 5000;

    const buildProps = () => {
      const props = generateDefaultProps();
      const recentDetection = {
        ...props.detections[0].catDogDetectorId,
        detectedAt: new Date(timestamp),
      };
      props.detectionObj = { catDogDetectorId: recentDetection };

      return props;
    };

    const toggleButton = () =>
      screen.getByRole('button', { name: /Show (recording|snapshot)/ });

    it('should display show recording button when in snapshot view', () => {
      renderView(buildProps());

      expect(toggleButton()).toHaveTextContent('Show recording');
    });

    it('should display show snapshot button when in recording view', () => {
      renderView(buildProps());

      fireEvent.click(toggleButton());

      expect(toggleButton()).toHaveTextContent('Show snapshot');
    });

    it('should toggle between snapshot and recording mode when the toggle button is clicked (when the stream is not an EEN stream)', () => {
      renderView(buildProps());

      fireEvent.click(toggleButton());
      expect(screen.getByTestId('stream-viewer-container')).toBeInTheDocument();

      fireEvent.click(toggleButton());
      expect(screen.queryByTestId('stream-viewer-container')).toBeNull();
    });

    it('should open the player with the correct timestamp when show recording button is clicked', () => {
      renderView(buildProps());

      fireEvent.click(toggleButton());

      const offSet = 3 * 1000;
      expect(screen.getByTestId('stream-viewer-container')).toHaveAttribute(
        'data-initial-timestamp',
        `${timestamp - offSet}`
      );
    });

    it('should go back to the original snapshot view when show snapshot buttons is clicked', () => {
      const props = buildProps();
      const { container } = renderView(props);
      const expectedDateString = getLocalDateTimeWithoutTz(
        new Date(timestamp),
        timezone,
        'dddd MMM Do'
      );
      const expectedTimeString = getLocalDateTime(
        new Date(timestamp),
        timezone,
        'hh:mm:ss a'
      );

      fireEvent.click(toggleButton());
      fireEvent.click(toggleButton());

      const headerSpans = container.querySelectorAll(
        '.DetectionView-header-title span'
      );
      expect(headerSpans[0].textContent).toEqual(props.stream.name);
      expect(headerSpans[1].textContent).toEqual(expectedDateString);
      expect(
        (container.querySelector('.DetectionView-date') as Element).textContent
      ).toEqual(`CAT DOG detection at ${expectedTimeString}`);
    });
  });

  describe('getDetectionBrief', () => {
    it('should display the detector name in the correct monitoring color', () => {
      const { container } = renderView(generateDefaultProps());

      const detectorName = container.querySelector(
        '.detection-brief__detectors span'
      ) as Element;
      expect(detectorName).toHaveStyle({ color: testColor });
    });

    it('should display the default color if monitoring color does not exist', () => {
      const props = generateDefaultProps();
      props.detectionObj = props.detections[1];
      const { container } = renderView(props);

      const detectorName = container.querySelector(
        '.detection-brief__detectors span'
      ) as Element;
      expect(detectorName).toHaveStyle({ color: DEFAULT_MONITORING_COLOR });
    });
  });

  describe('tracker detections', () => {
    const trackerDetection = {
      _id: 'detection1Id',
      screenshotUrl: 'screenshot-url.jpg',
      detector: {
        _id: 'catDogDetectorId',
        outputToHumanLabel: ['cat', 'dog'],
        outputToClasses: ['classCatId', 'classDogId'],
        detectorType: DETECTOR_TYPES.TRACKER,
      },
      feedTask: {
        _id: 'catDogFeedTaskId',
        permissionLevel: 'private',
        detection: { detectorName: 'cat dog' },
      },
      imagePredictions: [
        {
          network: 'catDogDetectorId',
          boundingBox: {
            top: 0.1,
            left: 0.1,
            height: 0.1,
            width: 0.1,
          },
          predictions: [
            {
              label: 'dog',
              score: 0.99,
            },
          ],
          trackId: '735ba86135ebc4f6',
        },
      ],
      detectedAt,
    };

    const trackerDetections = [
      {
        catDogDetectorId: trackerDetection,
      },
    ];

    const defaultTrackerProps = {
      timezone,
      detections: trackerDetections,
      detectionIdx: 0,
      detectionObj: trackerDetections[0],
      getOneVisibleTimestampDetection: (detectionObj: any) =>
        Object.values(detectionObj)[0],
      stream: {
        name: 'test stream',
        url: 'test-stream-url',
        createdAt: new Date(1603302316605),
        recording: { enabled: true, retentionDays: 30 },
      },
      detectors: {
        catDogDetectorId: {
          humanName: 'cat dog',
          detectorType: DETECTOR_TYPES.TRACKER,
        },
      },
      taskObjs: {
        catDogFeedTaskId: {
          colors: { color: testColor },
          region: {
            focusAreas: [
              {
                _id: 'catDogFocusAreaId',
                start: detectedAtTimestamp - 1000,
                end: null,
              },
            ],
          },
        },
        emotionFeedTaskId: {
          region: { focusAreas: [] },
        },
      },
      detectorIdLabelColorsMap: { mapping: [], type: 'flatMap' },
      feedbackByDetectionId: {},
    } as unknown as DetectionViewProps;

    it('can render tracker detections properly', () => {
      const { container } = renderView(defaultTrackerProps);

      expect(container).toMatchSnapshot();
    });

    it('can toggle trackerIds properly', async () => {
      const { container, getByText } = renderView(defaultTrackerProps);

      expect(screen.queryByText('bc4f6')).toBeNull();
      expect(getByText('dog')).toBeInTheDocument();
      fireEvent.keyDown(container, { key: 't' });

      await waitFor(() => expect(getByText('bc4f6')).toBeInTheDocument());
      expect(screen.queryByText('dog')).toBeNull();

      fireEvent.keyDown(container, { key: 't' });
      await waitFor(() => expect(getByText('dog')).toBeInTheDocument());
      expect(screen.queryByText('bc4f6')).toBeNull();
    });

    it('ignores hotkeys typed into a text field', () => {
      const { getByText } = renderView(defaultTrackerProps);
      // Rendered through RTL so cleanup removes it even if an assertion fails.
      const { getByTestId } = render(<input data-testid="text-field" />);

      fireEvent.keyDown(getByTestId('text-field'), { key: 't' });

      expect(getByText('dog')).toBeInTheDocument();
      expect(screen.queryByText('bc4f6')).toBeNull();
    });

    it('the detail eye hides only this detection', async () => {
      const { getByText } = renderView(defaultTrackerProps);

      // Opens showing its own boxes; the grid overlay flag no longer reaches
      // this component at all.
      expect(getByText('dog')).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('detail-overlay-eye-btn'));
      await waitFor(() => expect(screen.queryByText('dog')).toBeNull());
    });

    it('does not show the No Detection placeholder when the sidebar hides all predictions', () => {
      const props = {
        ...defaultTrackerProps,
        hiddenLabelGroupKeys: new Set(['catDogDetectorId:dog']),
      } as unknown as DetectionViewProps;

      const { queryByText } = renderView(props);

      // The sidebar has hidden the only label group, so no boxes show...
      expect(queryByText('dog')).toBeNull();
      // ...and it reads as a clean hide, not a "No Detection" placeholder.
      expect(queryByText('No Detection')).toBeNull();
    });

    it('master eye hide marks every sidebar row hidden (bidirectional sync)', () => {
      const setHiddenLabelGroupKeys = jest.fn();
      const setHiddenBboxIds = jest.fn();
      const setVisibleBboxOverrides = jest.fn();
      const props = {
        ...defaultTrackerProps,
        hiddenLabelGroupKeys: new Set<string>(),
        hiddenBboxIds: new Set<string>(),
        visibleBboxOverrides: new Set<string>(),
        setHiddenLabelGroupKeys,
        setHiddenBboxIds,
        setVisibleBboxOverrides,
      } as unknown as DetectionViewProps;

      renderView(props);

      // Master eye starts visible; click it to hide all.
      fireEvent.click(screen.getByTestId('detail-overlay-eye-btn'));

      // Every label group is now marked hidden, so the sidebar rows reflect it.
      expect(setHiddenLabelGroupKeys).toHaveBeenCalledWith(
        new Set(['catDogDetectorId:dog'])
      );
    });
  });
  describe('drawn boxes', () => {
    const catBox = {
      _id: 'box-cat',
      network: 'catDogDetectorId',
      boundingBox: { top: 0.1, left: 0.1, height: 0.1, width: 0.1 },
      predictions: [{ label: 'cat', score: 0.8, labelIndex: 0 }],
    };
    const dogBox = {
      _id: 'box-dog',
      network: 'catDogDetectorId',
      boundingBox: { top: 0.5, left: 0.5, height: 0.1, width: 0.1 },
      predictions: [{ label: 'dog', score: 0.8, labelIndex: 1 }],
    };

    const drawBoxes = (overrides: Partial<DetectionViewProps>) => {
      const detection = {
        ...catDogDetection,
        imagePredictions: [catBox, dogBox],
      };
      const props = {
        ...generateDefaultProps(),
        detections: [{ catDogDetectorId: detection }],
        detectionObj: { catDogDetectorId: detection },
        ...overrides,
      } as DetectionViewProps;

      renderView(props);
    };

    it('appends each box confidence to its on-image label when showConfidence is on', () => {
      drawBoxes({ showConfidence: true });

      expect(screen.getByText('cat 80%')).toBeInTheDocument();
      expect(screen.getByText('dog 80%')).toBeInTheDocument();
    });

    it('shows plain labels when showConfidence is off', () => {
      drawBoxes({ showConfidence: false });

      expect(screen.getByText('cat')).toBeInTheDocument();
      expect(screen.queryByText('cat 80%')).not.toBeInTheDocument();
    });

    it('flips showConfidence through setShowConfidence from the toolbar toggle', async () => {
      const setShowConfidence = jest.fn();
      drawBoxes({ showConfidence: false, setShowConfidence });

      await userEvent.click(screen.getByTestId('detail-show-confidence-btn'));

      expect(setShowConfidence).toHaveBeenCalledWith(true);
    });
  });

  // Deep-cloned per test: several tests mutate detector types and focus areas,
  // and shared fixture objects would leak those edits across tests.
  function generateDefaultProps(): DetectionViewProps {
    const cloneDetection = (detection: Record<string, any>) => ({
      ...detection,
      detector: { ...detection.detector },
      feedTask: { ...detection.feedTask },
      imagePredictions: detection.imagePredictions.map(
        (prediction: Record<string, any>) => ({ ...prediction })
      ),
    });
    const detectionsForRun = detections.map((detectionObj) =>
      Object.fromEntries(
        Object.entries(detectionObj).map(([detectorId, detection]) => [
          detectorId,
          cloneDetection(detection),
        ])
      )
    );

    return {
      timezone,
      detections: detectionsForRun,
      detectionIdx: 0,
      detectionObj: detectionsForRun[0],
      getOneVisibleTimestampDetection: (detectionObj) =>
        Object.values(detectionObj)[0],
      stream: {
        name: 'test stream',
        url: 'test-stream-url',
        createdAt: new Date(1603302316605),
        recording: { enabled: true, retentionDays: 30 },
        videoStream: true,
      },
      detectors: {
        catDogDetectorId: {
          humanName: 'cat dog',
        },
        emotionDetectorId: {
          humanName: 'Emotion',
        },
      },
      taskObjs: {
        catDogFeedTaskId: {
          colors: { color: testColor },
          region: {
            focusAreas: [
              {
                _id: 'catDogFocusAreaId',
                start: detectedAtTimestamp - 1000,
                end: null,
              },
            ],
          },
        },
        emotionFeedTaskId: {
          region: { focusAreas: [] },
        },
      },
      detectorIdLabelColorsMap: { mapping: [], type: 'flatMap' },
      feedbackByDetectionId: {},
      canDownloadAnnotatedDetectionImage: false,
    } as unknown as DetectionViewProps;
  }
});
