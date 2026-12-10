from django.urls import include, path
from django.conf import settings
from rest_framework.routers import DefaultRouter

from .views import (
    FinalGradeViewSet,
    GradeCategoryViewSet,
    GradeItemViewSet,
    GradePublicationViewSet,
    GradebookHistoryView,
    GradebookReleaseView,
    GradingTemplateItemViewSet,
    GradingTemplateViewSet,
    PeriodGradeViewSet,
    StudentCategoryGradeViewSet,
    StudentGradeItemScoreViewSet,
    SubjectGradingPolicyViewSet,
    StudentGradeOverviewView,
    TeacherGradebookView,
    TeacherGradesOverviewView,
    TeacherGradeSourceOptionsView,
)

app_name = 'grades'

router = DefaultRouter()
router.register('templates', GradingTemplateViewSet, basename='grading-template')
router.register('template-items', GradingTemplateItemViewSet, basename='grading-template-item')
router.register('subject-policies', SubjectGradingPolicyViewSet, basename='subject-grading-policy')
router.register('categories', GradeCategoryViewSet, basename='grade-category')
router.register('items', GradeItemViewSet, basename='grade-item')
if settings.ADVANCED_PRIVACY_FEATURES or settings.GRADEBOOK_PUBLISHING_ENABLED:
    router.register('publications', GradePublicationViewSet, basename='grade-publication')
router.register('item-scores', StudentGradeItemScoreViewSet, basename='student-grade-item-score')
router.register('student-categories', StudentCategoryGradeViewSet, basename='student-category-grade')
router.register('periods', PeriodGradeViewSet, basename='period-grade')
router.register('finals', FinalGradeViewSet, basename='final-grade')

urlpatterns = [
    path('overview/', StudentGradeOverviewView.as_view(), name='student-grade-overview'),
    path('teacher-overview/', TeacherGradesOverviewView.as_view(), name='teacher-grades-overview'),
    path('gradebook/', TeacherGradebookView.as_view(), name='teacher-gradebook'),
    path('gradebook/<int:schedule_id>/release/', GradebookReleaseView.as_view(), name='gradebook-release'),
    path('gradebook/<int:schedule_id>/history/', GradebookHistoryView.as_view(), name='gradebook-history'),
    path('source-options/', TeacherGradeSourceOptionsView.as_view(), name='teacher-grade-source-options'),
    path('', include(router.urls)),
]
