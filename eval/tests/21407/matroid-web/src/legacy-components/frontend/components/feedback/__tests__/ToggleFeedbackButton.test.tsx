/* eslint-disable no-magic-numbers */

import React from 'react';
import { render, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DETECTOR_TYPES } from '@matroid/common/src/shared_constants';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { rest } from 'msw';
import { setupServer } from 'msw/node';
import ToggleFeedbackButton from '../ToggleFeedbackButton';

jest.mock('@matroid/common/src/client/frontend_utils', () => ({
  ...jest.requireActual('@matroid/common/src/client/frontend_utils'),
  setPrimaryScrollbarVisibility: jest.fn(),
}));

jest.mock('antd', () => ({
  ...jest.requireActual('antd'),
  message: { success: () => {} },
}));

const saveCallSpy = jest.fn();
const deleteCallSpy = jest.fn();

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

describe('<ToggleFeedbackButton />', function () {
  beforeAll(() => {
    (global as any).swal = jest.fn().mockImplementation(() => ({
      then: (cb) => {
        if (cb) cb();
      },
    }));
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  const catLabel = {
    _id: 'cat-label-id',
    humanName: 'cat',
  };
  const dogLabel = {
    _id: 'dog-label-id',
    humanName: 'dog',
  };

  const testItemId = '123';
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
    detector: {
      _id: 'test-detector-id',
      outputToClasses: [catLabel, dogLabel],
      outputToHumanLabel: [catLabel.humanName, dogLabel.humanName],
      detectorType: DETECTOR_TYPES.DETECT,
    },
    imageId: testImageId,
    imagePredictions: [],
    visible: true,
    afterCreateFeedbackCallback: () => {},

    toggleIsEditingFeedback: () => {},
  } as any;

  beforeEach(() => {
    server.listen();
  });

  afterEach(() => {
    server.resetHandlers();
    jest.restoreAllMocks();
  });

  afterAll(() => {
    server.close();
  });

  it('should render correctly', () => {
    const { baseElement } = renderWithQueryClient(
      <ToggleFeedbackButton {...defaultProps} />
    );

    expect(baseElement).toMatchSnapshot();
  });

  it('should toggle into feedback editing mode when clicked', () => {
    const mockToggleIsEditingFeedback = jest.fn();

    const props = {
      ...defaultProps,
      toggleIsEditingFeedback: mockToggleIsEditingFeedback,
    };

    const { getByText } = renderWithQueryClient(
      <ToggleFeedbackButton {...props} />
    );

    const feedbackButton = getByText('Give feedback');

    expect(feedbackButton).toBeInTheDocument();

    fireEvent.click(feedbackButton);

    expect(mockToggleIsEditingFeedback).toHaveBeenCalled();
  });

  it('should allow users to accept all detections if no feedback is present', async () => {
    const props = {
      ...defaultProps,
      imagePredictions: existingPredictions,
    };

    const { getByText, getByTestId } = renderWithQueryClient(
      <ToggleFeedbackButton {...props} />
    );

    const quickOptionAnchor = getByTestId('feedback-quick-option-anchor');

    fireEvent.mouseEnter(quickOptionAnchor);

    await waitFor(() =>
      expect(getByText('Accept all detections')).toBeInTheDocument()
    );

    const acceptButton = getByText('Accept all detections');

    expect(acceptButton).toBeInTheDocument();

    fireEvent.click(acceptButton);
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

  it('should allow users to reject all detections if no feedback is present', async () => {
    const props = {
      ...defaultProps,
      imagePredictions: existingPredictions,
    };

    const { getByText, getByTestId } = renderWithQueryClient(
      <ToggleFeedbackButton {...props} />
    );

    const quickOptionAnchor = getByTestId('feedback-quick-option-anchor');

    fireEvent.mouseEnter(quickOptionAnchor);

    await waitFor(() =>
      expect(getByText(/reject all detections/i)).toBeInTheDocument()
    );

    const rejectButton = getByText(/reject all detections/i);

    expect(rejectButton).toBeInTheDocument();

    fireEvent.click(rejectButton);

    await waitFor(() =>
      expect(saveCallSpy).toHaveBeenCalledWith(testItemId, [])
    );
  });

  it('should allow users to remove feedback if present', async () => {
    server.use(
      rest.get('/api/detection/:detectionId/feedback', (req: any, res, ctx) => {
        return res(
          ctx.json({
            _id: 'test-feedback-image',
            annotations: [],
          })
        );
      })
    );

    const props = {
      ...defaultProps,
      imagePredictions: existingPredictions,
    };

    const { getByText, getByTestId } = renderWithQueryClient(
      <ToggleFeedbackButton {...props} />
    );

    const quickOptionAnchor = getByTestId('feedback-quick-option-anchor');

    fireEvent.mouseEnter(quickOptionAnchor);

    await waitFor(() =>
      expect(getByText('Remove feedback')).toBeInTheDocument()
    );

    const deleteButton = getByText('Remove feedback');

    fireEvent.click(deleteButton);

    await waitFor(() => expect(deleteCallSpy).toHaveBeenCalledWith(testItemId));
  });

  it('hotkeys should not be called when also pressing a modifier key', async () => {
    const modifierKeys = ['Shift', 'Alt', 'Control', 'Meta'];

    const mockToggleIsEditingFeedback = jest.fn();

    const props = {
      ...defaultProps,
      toggleIsEditingFeedback: mockToggleIsEditingFeedback,
    };

    renderWithQueryClient(<ToggleFeedbackButton {...props} />);

    for (const modifierKey of modifierKeys) {
      await userEvent.keyboard(`{${modifierKey}>}e{/${modifierKey}}`);
      expect(mockToggleIsEditingFeedback).not.toHaveBeenCalled();
    }
  });

  it('ignores hotkeys while a modal is open above it', async () => {
    const mockToggleIsEditingFeedback = jest.fn();

    renderWithQueryClient(
      <ToggleFeedbackButton
        {...defaultProps}
        toggleIsEditingFeedback={mockToggleIsEditingFeedback}
      />
    );
    // Rendered through RTL so cleanup removes it even if an assertion fails.
    render(<div className="ant-modal-wrap" />);

    await userEvent.keyboard('e');

    expect(mockToggleIsEditingFeedback).not.toHaveBeenCalled();
  });

  it('keeps its hotkeys when the modal it sits in is the only one open', async () => {
    const mockToggleIsEditingFeedback = jest.fn();

    renderWithQueryClient(
      <div className="ant-modal-wrap">
        <ToggleFeedbackButton
          {...defaultProps}
          toggleIsEditingFeedback={mockToggleIsEditingFeedback}
        />
      </div>
    );

    await userEvent.keyboard('e');

    expect(mockToggleIsEditingFeedback).toHaveBeenCalled();
  });

  it('non-modifier keys should allow hotkey presses to trigger their assigned functionality', async () => {
    const nonModifierKeys = ['h', ' '];

    const mockToggleIsEditingFeedback = jest.fn();

    const props = {
      ...defaultProps,
      toggleIsEditingFeedback: mockToggleIsEditingFeedback,
    };

    renderWithQueryClient(<ToggleFeedbackButton {...props} />);

    for (const nonModifierKey of nonModifierKeys) {
      await userEvent.keyboard(`{${nonModifierKey}>}e{/${nonModifierKey}}`);
      expect(mockToggleIsEditingFeedback).toHaveBeenCalled();
    }
  });
});
