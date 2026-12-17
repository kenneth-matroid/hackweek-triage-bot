/* eslint-disable no-magic-numbers */

import React from 'react';
import FeedbackEditor from '../FeedbackEditor';
import { render, fireEvent, waitFor } from '@testing-library/react';
import { DETECTOR_TYPES } from '@matroid/common/src/shared_constants';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { rest } from 'msw';
import { setupServer } from 'msw/node';

jest.mock('@matroid/common/src/client/frontend_utils', () => ({
  ...jest.requireActual('@matroid/common/src/client/frontend_utils'),
  setPrimaryScrollbarVisibility: jest.fn(),
}));

jest.mock('antd', () => ({
  ...jest.requireActual('antd'),
  message: { success: () => {} },
}));

const mockEditImageWrapperProps: Record<string, any>[] = [];

// A pass-through spy: the real editor still renders, so every other assertion and snapshot
// in this file is unaffected.
jest.mock(
  '@matroid/matroid-web/src/legacy-components/frontend/components/studio_annotator/EditImageWrapper',
  () => {
    const actual = jest.requireActual(
      '@matroid/matroid-web/src/legacy-components/frontend/components/studio_annotator/EditImageWrapper'
    );

    return {
      __esModule: true,
      default: (props: Record<string, any>) => {
        mockEditImageWrapperProps.push(props);

        return require('react').createElement(actual.default, props);
      },
    };
  }
);

const saveCallSpy = jest.fn();
const deleteCallSpy = jest.fn();

Object.defineProperty(window, '$', {
  value: () => ({
    removeClass: () => {},
    addClass: () => {},
  }),
});

// window.location is now mocked globally in jest-setup.ts

const server = setupServer(
  rest.get('/api/detection/:detectionId/feedback', (req: any, res, ctx) => {
    return res(ctx.json(null));
  }),
  rest.post('/api/detection/:detectionId/feedback', (req: any, res, ctx) => {
    const annotations = req?.body?.annotations;

    saveCallSpy(req.params.detectionId, annotations);

    return res(
      ctx.json({
        _id: 'test',
        annotations: annotations,
      })
    );
  }),
  rest.delete('/api/detection/:detectionId/feedback', (req: any, res, ctx) => {
    deleteCallSpy(req.params.detectionId);

    return res(
      ctx.json({
        message: `Successfully deleted detection feedback.`,
      })
    );
  }),
  rest.get('/api/detector/:detectorId/colors', (req, res, ctx) => {
    return res(ctx.json([]));
  })
);

const renderWithQueryClient = (
  component: React.ReactElement<any, string | React.JSXElementConstructor<any>>
) => {
  const queryClient = new QueryClient();

  return render(
    <QueryClientProvider client={queryClient}>{component}</QueryClientProvider>
  );
};

jest.mock('sweetalert2', () => ({
  fire: jest.fn().mockImplementation(() => ({
    then: (cb) => {
      if (cb) cb({ isConfirmed: true });
    },
  })),
}));

describe('<FeedbackEditor />', function () {
  beforeEach(() => {
    server.listen();
    jest.clearAllMocks();
    mockEditImageWrapperProps.length = 0;
  });

  afterEach(() => {
    server.resetHandlers();
    jest.restoreAllMocks();
  });

  afterAll(() => {
    server.close();
  });

  const catLabel = {
    _id: 'cat-label-id',
    humanName: 'cat',
  };
  const dogLabel = {
    _id: 'dog-label-id',
    humanName: 'dog',
  };

  const testItemId = 'test-item-id';
  const testImageId = 'test-image-id';
  const sampleBbox = { left: 0.1, top: 0.2, height: 0.4, width: 0.2 };
  const testPredictionId = 'existing-prediction-id';
  const existingPredictions = [
    {
      _id: testPredictionId,
      feedback: [],
      fromFeedback: false,
      boundingBox: sampleBbox,
      imageId: testImageId,
      predictions: [
        {
          label: 'cat',
          score: 0.8,
        },
      ] as any,
    },
  ];

  const defaultProps = {
    itemId: testItemId,
    itemType: 'detection',
    editorType: 'inline',
    detector: {
      _id: 'test-detector-id',
      outputToClasses: [catLabel, dogLabel],
      outputToHumanLabel: [catLabel.humanName, dogLabel.humanName],
      detectorType: DETECTOR_TYPES.DETECT,
    },
    imageId: testImageId,
    imagePredictions: [],
    imageUrl: 'image-url',
    labelColors: [],
    monitorings: [],
    open: true,
    handleCancel: () => {},
    handleSave: () => {},
    handleDelete: () => {},
    afterCreateFeedbackCallback: () => {},
  } as any;

  beforeAll(() => {
    server.listen();
  });

  afterEach(() => {
    server.resetHandlers();
    jest.restoreAllMocks();
  });

  afterAll(() => {
    server.close();
  });

  describe('Inline Mode', () => {
    const defaultInlineProps = {
      ...defaultProps,
      editorMode: 'inline',
    };

    it('should render correctly', () => {
      const { baseElement } = renderWithQueryClient(
        <FeedbackEditor {...defaultInlineProps} />
      );

      expect(baseElement).toMatchSnapshot();
    });

    it('should render the label selector with the default label selected', () => {
      const { getByText, queryByText } = renderWithQueryClient(
        <FeedbackEditor {...defaultInlineProps} />
      );

      expect(getByText(catLabel.humanName)).toBeInTheDocument();
      expect(queryByText(dogLabel.humanName)).not.toBeInTheDocument();
    });

    it('should cycle through labels when tab is pressed', () => {
      const { baseElement, queryByText } = renderWithQueryClient(
        <FeedbackEditor {...defaultInlineProps} />
      );

      expect(queryByText(catLabel.humanName)).toBeInTheDocument();
      expect(queryByText(dogLabel.humanName)).not.toBeInTheDocument();

      fireEvent.keyDown(baseElement, { key: 'Tab' });

      expect(queryByText(catLabel.humanName)).not.toBeInTheDocument();
      expect(queryByText(dogLabel.humanName)).toBeInTheDocument();
    });

    it('should not cycle labels while a modal is open above the editor', () => {
      const { baseElement, queryByText } = renderWithQueryClient(
        <FeedbackEditor {...defaultInlineProps} />
      );
      // Rendered through RTL so cleanup removes it even if an assertion fails.
      render(<div className="ant-modal-wrap" />);

      fireEvent.keyDown(baseElement, { key: 'Tab' });

      expect(queryByText(catLabel.humanName)).toBeInTheDocument();
      expect(queryByText(dogLabel.humanName)).not.toBeInTheDocument();
    });

    it('should save existing detection/classification predictions to a feedback image on save', async () => {
      const editorRef: any = React.createRef();

      const props = {
        ...defaultInlineProps,
        imagePredictions: existingPredictions,
        ref: editorRef,
      };

      renderWithQueryClient(<FeedbackEditor {...props} />);

      editorRef.current.saveAndReset();

      const expectedSavedAnnotations = [
        {
          _id: testPredictionId,
          boundingBox: sampleBbox,
          image: testImageId,
          label: catLabel._id,
        },
      ];

      await waitFor(() =>
        expect(saveCallSpy).toHaveBeenCalledWith(
          testItemId,
          expectedSavedAnnotations
        )
      );
    });
  });

  describe('Modal Mode', () => {
    const defaultModalProps = {
      ...defaultProps,
      editorType: 'modal',
    };

    it('should render correctly', () => {
      const { baseElement } = renderWithQueryClient(
        <FeedbackEditor {...defaultModalProps} />
      );

      expect(baseElement).toMatchSnapshot();
    });

    it('should render the label selector with the default label selected', () => {
      const { getByText, queryByText } = renderWithQueryClient(
        <FeedbackEditor {...defaultModalProps} />
      );

      expect(getByText(catLabel.humanName)).toBeInTheDocument();
      expect(queryByText(dogLabel.humanName)).not.toBeInTheDocument();
    });

    it('should cycle through labels when tab is pressed', () => {
      const { baseElement, queryByText } = renderWithQueryClient(
        <FeedbackEditor {...defaultModalProps} />
      );

      expect(queryByText(catLabel.humanName)).toBeInTheDocument();
      expect(queryByText(dogLabel.humanName)).not.toBeInTheDocument();

      fireEvent.keyDown(baseElement, { key: 'Tab' });

      expect(queryByText(catLabel.humanName)).not.toBeInTheDocument();
      expect(queryByText(dogLabel.humanName)).toBeInTheDocument();
    });

    it('should show a remove feedback button when feedback is present', async () => {
      server.use(
        rest.get(
          '/api/detection/:detectionId/feedback',
          (req: any, res, ctx) => {
            return res(
              ctx.json({
                _id: 'test-feedback-image',
                annotations: [],
              })
            );
          }
        )
      );

      const { getByText } = renderWithQueryClient(
        <FeedbackEditor {...defaultModalProps} />
      );

      await waitFor(() =>
        expect(getByText(/remove feedback/i)).toBeInTheDocument()
      );

      const removeFeedbackButton = getByText(/remove feedback/i);

      expect(removeFeedbackButton).toBeInTheDocument();

      fireEvent.click(removeFeedbackButton);

      await waitFor(() =>
        expect(deleteCallSpy).toHaveBeenCalledWith(testItemId)
      );
    });

    it('should save existing detection/classification predictions to a feedback image on save', async () => {
      const editorRef: any = React.createRef();

      const props = {
        ...defaultModalProps,
        imagePredictions: existingPredictions,
        ref: editorRef,
      };

      renderWithQueryClient(<FeedbackEditor {...props} />);

      editorRef.current.saveAndReset();

      const expectedSavedAnnotations = [
        {
          _id: testPredictionId,
          boundingBox: sampleBbox,
          image: testImageId,
          label: catLabel._id,
        },
      ];

      await waitFor(() =>
        expect(saveCallSpy).toHaveBeenCalledWith(
          testItemId,
          expectedSavedAnnotations
        )
      );
    });

    it('should render monitoring info and a change monitoring button if applicable', () => {
      const mockDeselectMonitoring = jest.fn();

      const props = {
        ...defaultModalProps,
        monitorings: [
          {
            _id: 'monitoring-id',
          },
          {
            _id: 'second-monitoring-id',
          },
        ],
        monitoringName: 'test-monitoring',
        onDeselectMonitoring: mockDeselectMonitoring,
      };

      const { getByText } = renderWithQueryClient(
        <FeedbackEditor {...props} />
      );

      expect(getByText('Monitoring:')).toBeInTheDocument();

      const changeMonitoringButton = getByText('Change Monitoring');

      expect(changeMonitoringButton).toBeInTheDocument();

      fireEvent.click(changeMonitoringButton);

      expect(mockDeselectMonitoring).toHaveBeenCalled();
    });

    it('should also save feedback for custom detector if customDetDetectionId is provided', async () => {
      const editorRef: any = React.createRef();

      const props = {
        ...defaultModalProps,
        imagePredictions: existingPredictions,
        ref: editorRef,
        customDetDetectionId: 'customdet-detection-id',
      };

      renderWithQueryClient(<FeedbackEditor {...props} />);

      editorRef.current.saveAndReset();

      await waitFor(() => {
        expect(saveCallSpy).toHaveBeenCalledTimes(2);

        // Check the first parameter of both calls
        expect(saveCallSpy.mock.calls[0][0]).toBe(testItemId);
        expect(saveCallSpy.mock.calls[1][0]).toBe('customdet-detection-id');
      });
    });

    it('should load existing feedback annotations when feedback is provided', async () => {
      const existingAnnotation = {
        _id: 'existing-annotation-id',
        image: testImageId,
        label: {
          _id: dogLabel._id,
          humanName: dogLabel.humanName,
        },
        boundingBox: {
          left: 0.3,
          top: 0.4,
          width: 0.2,
          height: 0.2,
        },
        segments: [],
      };

      server.use(
        rest.get(
          '/api/detection/:detectionId/feedback',
          (req: any, res, ctx) => {
            return res(
              ctx.json({
                _id: 'test-feedback-image',
                annotations: [existingAnnotation],
              })
            );
          }
        )
      );

      const { getByTestId } = renderWithQueryClient(
        <FeedbackEditor {...defaultModalProps} />
      );

      await waitFor(() => {
        // Should render the bbox for the existing annotation
        const bboxDraw = getByTestId('bbox-draw-main');
        expect(bboxDraw).toBeInTheDocument();
        // Verify the bbox is positioned correctly
        expect(bboxDraw).toHaveStyle({
          left: '30%',
          top: '40%',
          width: '20%',
          height: '20%',
        });
      });
    });

    it('should handle annotations with label as string ID', async () => {
      const existingAnnotation = {
        _id: 'existing-annotation-id',
        image: testImageId,
        label: dogLabel._id, // Label as string ID instead of object
        boundingBox: {
          left: 0.3,
          top: 0.4,
          width: 0.2,
          height: 0.2,
        },
        segments: [],
      };

      server.use(
        rest.get(
          '/api/detection/:detectionId/feedback',
          (req: any, res, ctx) => {
            return res(
              ctx.json({
                _id: 'test-feedback-image',
                annotations: [existingAnnotation],
              })
            );
          }
        )
      );

      const { getByTestId } = renderWithQueryClient(
        <FeedbackEditor {...defaultModalProps} />
      );

      await waitFor(() => {
        // Should still be able to render the annotation even with string label ID
        const bboxDraw = getByTestId('bbox-draw-main');
        expect(bboxDraw).toBeInTheDocument();
      });
    });

    it('should handle label colors correctly', async () => {
      const labelColorsData = [
        {
          _id: 'color-1',
          label: catLabel,
          color: '#FF0000',
        },
        {
          _id: 'color-2',
          label: dogLabel,
          color: '#00FF00',
        },
      ];

      server.use(
        rest.get('/api/detector/:detectorId/colors', (req, res, ctx) => {
          return res(ctx.json(labelColorsData));
        })
      );

      const props = {
        ...defaultModalProps,
        labelColors: labelColorsData,
      };

      const { getByText } = renderWithQueryClient(
        <FeedbackEditor {...props} />
      );

      await waitFor(() => {
        expect(getByText(catLabel.humanName)).toBeInTheDocument();
      });
    });

    it('should handle panoptic detector type', () => {
      const panopticDetector = {
        _id: 'panoptic-detector-id',
        outputToClasses: [catLabel, dogLabel],
        outputToHumanLabel: [catLabel.humanName, dogLabel.humanName],
        detectorType: DETECTOR_TYPES.PANOPTIC,
      };

      const props = {
        ...defaultModalProps,
        detector: panopticDetector,
      };

      const { getByText } = renderWithQueryClient(
        <FeedbackEditor {...props} />
      );

      expect(getByText(catLabel.humanName)).toBeInTheDocument();
    });

    it('should cycle through labels correctly when current label is not found', () => {
      const { baseElement, queryByText } = renderWithQueryClient(
        <FeedbackEditor {...defaultModalProps} />
      );

      // Initially cat is selected
      expect(queryByText(catLabel.humanName)).toBeInTheDocument();
      expect(queryByText(dogLabel.humanName)).not.toBeInTheDocument();

      // Press Tab to cycle to dog
      fireEvent.keyDown(baseElement, { key: 'Tab' });

      expect(queryByText(catLabel.humanName)).not.toBeInTheDocument();
      expect(queryByText(dogLabel.humanName)).toBeInTheDocument();

      // Press Tab again to cycle back to cat
      fireEvent.keyDown(baseElement, { key: 'Tab' });

      expect(queryByText(catLabel.humanName)).toBeInTheDocument();
      expect(queryByText(dogLabel.humanName)).not.toBeInTheDocument();
    });

    it('should handle remove feedback with customDetDetectionId', async () => {
      server.use(
        rest.get(
          '/api/detection/:detectionId/feedback',
          (req: any, res, ctx) => {
            return res(
              ctx.json({
                _id: 'test-feedback-image',
                annotations: [],
              })
            );
          }
        )
      );

      const mockSetFeedbackImageByItemId = jest.fn();
      const mockAfterCreateFeedbackCallback = jest.fn();

      const props = {
        ...defaultModalProps,
        customDetDetectionId: 'customdet-detection-id',
        setFeedbackImageByItemId: mockSetFeedbackImageByItemId,
        afterCreateFeedbackCallback: mockAfterCreateFeedbackCallback,
      };

      const { getByText } = renderWithQueryClient(
        <FeedbackEditor {...props} />
      );

      await waitFor(() =>
        expect(getByText(/remove feedback/i)).toBeInTheDocument()
      );

      const removeFeedbackButton = getByText(/remove feedback/i);
      fireEvent.click(removeFeedbackButton);

      await waitFor(() => {
        expect(deleteCallSpy).toHaveBeenCalledWith(testItemId);
        expect(deleteCallSpy).toHaveBeenCalledWith('customdet-detection-id');
      });
    });

    it('should handle empty label colors gracefully', () => {
      const props = {
        ...defaultModalProps,
        labelColors: [],
      };

      const { getByText } = renderWithQueryClient(
        <FeedbackEditor {...props} />
      );

      expect(getByText(catLabel.humanName)).toBeInTheDocument();
    });

    it('should handle detector with populated outputToClasses', () => {
      const populatedDetector = {
        _id: 'test-detector-id',
        outputToClasses: [
          { _id: catLabel._id, humanName: catLabel.humanName },
          { _id: dogLabel._id, humanName: dogLabel.humanName },
        ],
        outputToHumanLabel: [catLabel.humanName, dogLabel.humanName],
        detectorType: DETECTOR_TYPES.DETECT,
      };

      const props = {
        ...defaultModalProps,
        detector: populatedDetector,
      };

      const { getByText } = renderWithQueryClient(
        <FeedbackEditor {...props} />
      );

      expect(getByText(catLabel.humanName)).toBeInTheDocument();
    });

    it('should handle detector with unpopulated outputToClasses (string IDs)', () => {
      const unpopulatedDetector = {
        _id: 'test-detector-id',
        outputToClasses: [catLabel._id, dogLabel._id], // Just IDs, not objects
        outputToHumanLabel: [catLabel.humanName, dogLabel.humanName],
        detectorType: DETECTOR_TYPES.DETECT,
      };

      const props = {
        ...defaultModalProps,
        detector: unpopulatedDetector,
      };

      const { getByText } = renderWithQueryClient(
        <FeedbackEditor {...props} />
      );

      expect(getByText(catLabel.humanName)).toBeInTheDocument();
    });

    it('should handle single label detector (no cycling)', () => {
      const singleLabelDetector = {
        _id: 'test-detector-id',
        outputToClasses: [catLabel],
        outputToHumanLabel: [catLabel.humanName],
        detectorType: DETECTOR_TYPES.DETECT,
      };

      const props = {
        ...defaultModalProps,
        detector: singleLabelDetector,
      };

      const { baseElement, getByText, queryByText } = renderWithQueryClient(
        <FeedbackEditor {...props} />
      );

      expect(getByText(catLabel.humanName)).toBeInTheDocument();

      // Pressing Tab should not change anything when there's only one label
      fireEvent.keyDown(baseElement, { key: 'Tab' });

      expect(getByText(catLabel.humanName)).toBeInTheDocument();
      expect(queryByText(dogLabel.humanName)).not.toBeInTheDocument();
    });
  });

  describe('Segmentation', () => {
    const panopticDetector = {
      _id: 'panoptic-detector-id',
      outputToClasses: [catLabel, dogLabel],
      outputToHumanLabel: [catLabel.humanName, dogLabel.humanName],
      detectorType: DETECTOR_TYPES.PANOPTIC,
    };

    const defaultSegmentationProps = {
      ...defaultProps,
      detector: panopticDetector,
      editorType: 'modal' as const,
    };

    it('should render SegmentationEditor for panoptic detectors', () => {
      const { getByTestId } = renderWithQueryClient(
        <FeedbackEditor {...defaultSegmentationProps} />
      );

      // SegmentationEditor should be rendered for panoptic detectors
      expect(getByTestId('segmentation-edit-main')).toBeInTheDocument();
    });

    it('should load existing segmentation annotations', async () => {
      const existingSegmentation = {
        _id: 'existing-segmentation-id',
        image: testImageId,
        label: {
          _id: dogLabel._id,
          humanName: dogLabel.humanName,
        },
        boundingBox: {
          left: 0.2,
          top: 0.3,
          width: 0.3,
          height: 0.3,
        },
        segments: [
          {
            extPoints: [
              [100, 100],
              [200, 100],
              [200, 200],
              [100, 200],
            ],
            intPoints: [],
          },
        ],
      };

      server.use(
        rest.get(
          '/api/detection/:detectionId/feedback',
          (req: any, res, ctx) => {
            return res(
              ctx.json({
                _id: 'test-feedback-image',
                annotations: [existingSegmentation],
              })
            );
          }
        )
      );

      const { getByTestId } = renderWithQueryClient(
        <FeedbackEditor {...defaultSegmentationProps} />
      );

      await waitFor(() => {
        // Should render the segmentation canvas
        expect(getByTestId('segmentation-edit-main')).toBeInTheDocument();
        expect(getByTestId('segmentation-main-canvas')).toBeInTheDocument();
      });
    });

    it('should handle segmentation annotations with label as string ID', async () => {
      const existingSegmentation = {
        _id: 'existing-segmentation-id',
        image: testImageId,
        label: dogLabel._id, // Label as string ID
        boundingBox: {
          left: 0.2,
          top: 0.3,
          width: 0.3,
          height: 0.3,
        },
        segments: [
          {
            extPoints: [
              [100, 100],
              [200, 100],
              [200, 200],
              [100, 200],
            ],
            intPoints: [],
          },
        ],
      };

      server.use(
        rest.get(
          '/api/detection/:detectionId/feedback',
          (req: any, res, ctx) => {
            return res(
              ctx.json({
                _id: 'test-feedback-image',
                annotations: [existingSegmentation],
              })
            );
          }
        )
      );

      const { getByTestId } = renderWithQueryClient(
        <FeedbackEditor {...defaultSegmentationProps} />
      );

      await waitFor(() => {
        // Should still render segmentation even with string label ID
        expect(getByTestId('segmentation-edit-main')).toBeInTheDocument();
      });
    });

    it('should save segmentation annotations correctly', async () => {
      const editorRef: any = React.createRef();

      const props = {
        ...defaultSegmentationProps,
        ref: editorRef,
      };

      renderWithQueryClient(<FeedbackEditor {...props} />);

      editorRef.current.saveAndReset();

      await waitFor(() => {
        expect(saveCallSpy).toHaveBeenCalled();
      });
    });

    it('should handle empty segments array', async () => {
      const existingAnnotation = {
        _id: 'existing-annotation-id',
        image: testImageId,
        label: {
          _id: dogLabel._id,
          humanName: dogLabel.humanName,
        },
        boundingBox: {
          left: 0.3,
          top: 0.4,
          width: 0.2,
          height: 0.2,
        },
        segments: [],
      };

      server.use(
        rest.get(
          '/api/detection/:detectionId/feedback',
          (req: any, res, ctx) => {
            return res(
              ctx.json({
                _id: 'test-feedback-image',
                annotations: [existingAnnotation],
              })
            );
          }
        )
      );

      const { getByTestId } = renderWithQueryClient(
        <FeedbackEditor {...defaultSegmentationProps} />
      );

      await waitFor(() => {
        expect(getByTestId('segmentation-edit-main')).toBeInTheDocument();
      });
    });

    it('should handle segmentation with missing extPoints', async () => {
      const existingSegmentation = {
        _id: 'existing-segmentation-id',
        image: testImageId,
        label: {
          _id: dogLabel._id,
          humanName: dogLabel.humanName,
        },
        boundingBox: {
          left: 0.2,
          top: 0.3,
          width: 0.3,
          height: 0.3,
        },
        segments: [
          {
            // Missing extPoints
            intPoints: [],
          },
        ],
      };

      server.use(
        rest.get(
          '/api/detection/:detectionId/feedback',
          (req: any, res, ctx) => {
            return res(
              ctx.json({
                _id: 'test-feedback-image',
                annotations: [existingSegmentation],
              })
            );
          }
        )
      );

      const { getByTestId } = renderWithQueryClient(
        <FeedbackEditor {...defaultSegmentationProps} />
      );

      await waitFor(() => {
        expect(getByTestId('segmentation-edit-main')).toBeInTheDocument();
      });
    });

    it('should keep rendering when the detector switches to a non-panoptic one', () => {
      const queryClient = new QueryClient();
      const renderEditor = (detector: Record<string, any>) => (
        <QueryClientProvider client={queryClient}>
          <FeedbackEditor {...defaultSegmentationProps} detector={detector} />
        </QueryClientProvider>
      );

      // The detections list swaps this prop on a mounted editor, so anything that runs only
      // for panoptic detectors has to run for the others too.
      const { rerender } = render(renderEditor(panopticDetector));

      expect(() => rerender(renderEditor(defaultProps.detector))).not.toThrow();
    });

    it('should pass its measured container dimensions to the image editor when it opens', () => {
      const containerHeight = 396;
      const containerWidth = 624;

      jest
        .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
        .mockReturnValue(containerHeight);
      jest
        .spyOn(HTMLElement.prototype, 'offsetWidth', 'get')
        .mockReturnValue(containerWidth);

      const queryClient = new QueryClient();
      const renderEditor = (open: boolean) => (
        <QueryClientProvider client={queryClient}>
          <FeedbackEditor {...defaultProps} editorType="modal" open={open} />
        </QueryClientProvider>
      );

      // The modal destroys its content while closed, so the container attaches on this
      // transition, with no interaction left to re-render the editor afterwards.
      const { rerender } = render(renderEditor(false));
      rerender(renderEditor(true));

      expect(
        mockEditImageWrapperProps[mockEditImageWrapperProps.length - 1]
          ?.containerDimensions
      ).toEqual({ height: containerHeight, width: containerWidth });
    });

    it('should use EditImageWrapper for non-panoptic detectors', () => {
      const nonPanopticProps = {
        ...defaultProps,
        editorType: 'modal' as const,
      };

      const { getByTestId } = renderWithQueryClient(
        <FeedbackEditor {...nonPanopticProps} />
      );

      expect(getByTestId('bbox-edit-main')).toBeInTheDocument();
    });

    it('should render SAM auto-mask tool in toolbar for panoptic detectors', () => {
      const { getByTestId } = renderWithQueryClient(
        <FeedbackEditor {...defaultSegmentationProps} />
      );

      expect(getByTestId('studio-toolbar')).toBeInTheDocument();

      // Should have auto-mask button (SAM tool)
      const autoMaskButton = getByTestId('studio-toolbar-button-auto-mask');
      expect(autoMaskButton).toBeInTheDocument();
    });

    it('should render SAM tool as first tool, before brush and eraser', () => {
      const { getByTestId } = renderWithQueryClient(
        <FeedbackEditor {...defaultSegmentationProps} />
      );

      const toolbar = getByTestId('studio-toolbar');
      const buttons = toolbar.querySelectorAll(
        '[data-testid^="studio-toolbar-button-"]'
      );

      expect(buttons[0]).toHaveAttribute(
        'data-testid',
        'studio-toolbar-button-auto-mask'
      );

      expect(buttons[1]).toHaveAttribute(
        'data-testid',
        'studio-toolbar-button-brush'
      );

      expect(buttons[2]).toHaveAttribute(
        'data-testid',
        'studio-toolbar-button-erase'
      );
    });

    it('should render SegmentAnythingMenu in submenu when SEGMENT tool is active', () => {
      const { getByTestId } = renderWithQueryClient(
        <FeedbackEditor {...defaultSegmentationProps} />
      );

      const autoMaskButton = getByTestId('studio-toolbar-button-auto-mask');
      fireEvent.click(autoMaskButton);

      // Should render SegmentAnythingMenu in submenu
      expect(getByTestId('segment-anything-menu')).toBeInTheDocument();
    });

    it('should initialize with SEGMENT tool for panoptic detectors', () => {
      const { getByTestId } = renderWithQueryClient(
        <FeedbackEditor {...defaultSegmentationProps} />
      );

      const autoMaskButton = getByTestId('studio-toolbar-button-auto-mask');
      expect(autoMaskButton).toHaveClass('ant-btn-primary');
    });

    it('should show BrushSizeMenu in submenu when brush tool is active', () => {
      const { getByTestId } = renderWithQueryClient(
        <FeedbackEditor {...defaultSegmentationProps} />
      );

      const brushButton = getByTestId('studio-toolbar-button-brush');
      fireEvent.click(brushButton);

      expect(getByTestId('segmentation-brush-size-menu')).toBeInTheDocument();
    });
  });
});
