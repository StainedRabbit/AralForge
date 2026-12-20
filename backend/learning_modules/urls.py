from django.urls import include, path
from rest_framework.routers import DefaultRouter

from .views import (
    ModuleAccessViewSet,
    ModuleActivityAnswerViewSet,
    ModuleActivityAttemptViewSet,
    ModuleActivityMatchingPairViewSet,
    ModuleActivityQuestionChoiceViewSet,
    ModuleActivityQuestionViewSet,
    ModuleActivitySubmissionViewSet,
    ModuleActivityViewSet,
    GlobalQuizSubmissionAccessView,
    ModuleLessonAssetViewSet,
    ModuleLessonViewSet,
    ModuleLessonExampleViewSet,
    ModuleLessonProgressViewSet,
    MainActivityAttemptResetView,
    ModuleProgressViewSet,
    ModuleTopicProgressViewSet,
    ModuleTopicViewSet,
    ModuleViewSet,
    StudentMainActivityAttemptResetView,
    StudentQuizSubmissionAccessView,
)

app_name = 'learning_modules'

router = DefaultRouter()
router.register('modules', ModuleViewSet, basename='module')
router.register('topics', ModuleTopicViewSet, basename='module-topic')
router.register('lessons', ModuleLessonViewSet, basename='module-lesson')
router.register('lesson-assets', ModuleLessonAssetViewSet, basename='module-lesson-asset')
router.register('lesson-examples', ModuleLessonExampleViewSet, basename='module-lesson-example')
router.register('access', ModuleAccessViewSet, basename='module-access')
router.register('activities', ModuleActivityViewSet, basename='module-activity')
router.register('activity-questions', ModuleActivityQuestionViewSet, basename='module-activity-question')
router.register('activity-choices', ModuleActivityQuestionChoiceViewSet, basename='module-activity-choice')
router.register('activity-matching-pairs', ModuleActivityMatchingPairViewSet, basename='module-activity-matching-pair')
router.register('activity-attempts', ModuleActivityAttemptViewSet, basename='module-activity-attempt')
router.register('activity-answers', ModuleActivityAnswerViewSet, basename='module-activity-answer')
router.register('submissions', ModuleActivitySubmissionViewSet, basename='module-activity-submission')
router.register('progress', ModuleProgressViewSet, basename='module-progress')
router.register('topic-progress', ModuleTopicProgressViewSet, basename='module-topic-progress')
router.register('lesson-progress', ModuleLessonProgressViewSet, basename='module-lesson-progress')

urlpatterns = [
    path(
        'quiz-submission-access/global/',
        GlobalQuizSubmissionAccessView.as_view(),
        name='global-quiz-submission-access',
    ),
    path(
        'quiz-submission-access/students/<int:student_id>/',
        StudentQuizSubmissionAccessView.as_view(),
        name='student-quiz-submission-access',
    ),
    path('attempt-resets/main-activity/', MainActivityAttemptResetView.as_view(), name='main-activity-attempt-reset'),
    path(
        'attempt-resets/students/<int:student_id>/',
        StudentMainActivityAttemptResetView.as_view(),
        name='student-main-activity-attempt-reset',
    ),
    path('', include(router.urls)),
]
