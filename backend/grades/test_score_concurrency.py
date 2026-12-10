from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from unittest import skipUnless

from django.db import close_old_connections, connection
from django.test import TransactionTestCase
from rest_framework.test import APIClient

from accounts.models import User
from subjects.models import ScheduleStudent, SchoolYear, SchoolYearSemester, Semester, Subject, SubjectSchedule

from .models import GradeCategory, GradeItem, StudentGradeItemScore


@skipUnless(connection.vendor == 'postgresql', 'PostgreSQL row locks required')
class GradeScoreConcurrencyTests(TransactionTestCase):
    def test_two_tabs_cannot_replace_the_same_initial_score_silently(self):
        teacher = User.objects.create_user(username='grade-race-teacher', role=User.Role.TEACHER)
        student = User.objects.create_user(username='grade-race-student', role=User.Role.STUDENT)
        subject = Subject.objects.create(code='GRADE-RACE', name='Grade concurrency')
        year = SchoolYear.objects.create(start_year=2040, end_year=2041)
        term = SchoolYearSemester.objects.create(school_year=year, semester=Semester.FIRST)
        schedule = SubjectSchedule.objects.create(
            subject=subject, school_year_semester=term, start_time='08:00', end_time='09:00',
            days='MWF', section='A', created_by=teacher,
        )
        ScheduleStudent.objects.create(schedule=schedule, student=student)
        category = GradeCategory.objects.create(subject=subject, category='QUIZ', name='Quiz', weight=100)
        item = GradeItem.objects.create(schedule=schedule, grade_category=category, title='Manual score', points_possible=10)
        ready = Barrier(2, timeout=10)

        def submit(value):
            close_old_connections()
            try:
                client = APIClient()
                client.force_authenticate(teacher)
                ready.wait()
                response = client.post('/api/grades/item-scores/batch/', {'changes': [{
                    'grade_item': item.pk, 'student': student.pk, 'raw_score': value,
                    'item_revision': item.updated_at.isoformat(), 'score_revision': None,
                }]}, format='json')
                return response.status_code
            finally:
                connection.close()

        with ThreadPoolExecutor(max_workers=2) as pool:
            statuses = list(pool.map(submit, ('5.00', '8.00')))

        self.assertCountEqual(statuses, [200, 409])
        self.assertEqual(StudentGradeItemScore.objects.filter(grade_item=item, student=student).count(), 1)
